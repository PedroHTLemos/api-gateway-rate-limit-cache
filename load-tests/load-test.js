import http from "k6/http";
import { check, sleep } from "k6";
import { Trend, Counter } from "k6/metrics";
import exec from "k6/execution";

// Métricas customizadas, separadas por status de cache
const cacheHitLatency = new Trend("cache_hit_latency_ms");
const cacheHitAfterLockWaitLatency = new Trend("cache_hit_after_lock_wait_latency_ms");
const cacheMissLatency = new Trend("cache_miss_latency_ms");
const rateLimitedCount = new Counter("rate_limited_429s");

const BASE_URL = __ENV.BASE_URL || "http://localhost:8000";

// Username fixo: garante que warm-up e leitura subsequente caiam na mesma chave de cache
const CACHE_USER = "octocat";

// Lista de usuários reais do GitHub para gerar MISS sem reciclar o mesmo cache
const SAMPLE_USERS = [
  "torvalds", "gaearon", "sindresorhus", "yyx990803", "tj",
  "addyosmani", "kentcdodds", "wesbos", "getify", "jeresig",
];

// Usuários exclusivos do cenário isolado de MISS (não compartilhados com
// os outros cenários, pra evitar qualquer cache aquecido por outro teste).
const MISS_TEST_USERS = [
  "mojombo", "defunkt", "pjhyett", "wycats", "ezmobius",
  "ivey", "evanphx", "vanpelt", "wayneeseguin", "brynary",
];

export const options = {
  scenarios: {
    // Cenário 0: mede MISS puro, sequencial (1 VU), sem concorrência,
    // pra não disparar o lock-wait/stampede. Cada iteração usa um
    // username único e recém-purgado em setup().
    cache_miss_isolated: {
      executor: "shared-iterations",
      vus: 1,
      iterations: MISS_TEST_USERS.length,
      exec: "missOnly",
      startTime: "0s",
      maxDuration: "30s",
    },
    // Cenário 1: mede latência de cache HIT em alta concorrência,
    // após warm-up manual (ver instruções de execução).
    cache_hit_benchmark: {
      executor: "constant-vus",
      vus: 20,
      duration: "20s",
      exec: "hitCache",
      startTime: "10s",
    },
    // Cenário 2: MISS em taxa constante (5 req/s por 20 s). Cada iteração apaga
    // o cache do usuário e faz o GET logo depois, então o GET é sempre MISS real.
    // Não mede rate limit: com o override o limite é 1.000.000. O comportamento
    // do limitador é coberto pelos testes automatizados (tests/).
    cache_miss_constant_rate: {
      executor: "constant-arrival-rate",
      rate: 5,
      timeUnit: "1s",
      duration: "20s",
      preAllocatedVUs: 5,
      maxVUs: 20,
      exec: "missConstantRate",
      startTime: "35s",
    },
  },
  thresholds: {
    "cache_hit_latency_ms": ["p(95)<50"], // HIT imediato apenas
    "checks": ["rate>0.95"],
  },
};

// Trata 200, 404 e 429 como "esperados" para as métricas HTTP nativas do k6
// (caso contrário, todo 429 aparece como http_req_failed, o que é ruído aqui).
http.setResponseCallback(http.expectedStatuses(200, 404, 429));

// Roda uma vez antes do teste: purga o cache de todos os usuários envolvidos,
// garantindo que as primeiras leituras de cada um sejam MISS reais (origin),
// e não restos de uma execução anterior do teste.
export function setup() {
  const usersToReset = [CACHE_USER, ...SAMPLE_USERS, ...MISS_TEST_USERS];
  for (const user of usersToReset) {
    http.del(`${BASE_URL}/github/users/${user}/cache`, null, {
      headers: { "X-API-Key": __ENV.API_KEY || "" },
    });
  }
}

// MISS puro: 1 VU, sequencial, sem concorrência. Cada username já foi
// purgado em setup() e nenhum outro cenário toca nesses usernames, então
// toda leitura aqui é garantidamente uma chamada real à origin.
export function missOnly() {
  const user = MISS_TEST_USERS[(exec.scenario.iterationInTest) % MISS_TEST_USERS.length];
  const res = http.get(`${BASE_URL}/github/users/${user}`, {
    headers: { "X-API-Key": __ENV.API_KEY || "" },
  });
  const cacheStatus = res.headers["X-Cache"];

  check(res, { "status is 200": (r) => r.status === 200 });

  if (res.status === 200 && cacheStatus === "MISS") {
    cacheMissLatency.add(res.timings.duration);
  }
}

export function hitCache() {
  const res = http.get(`${BASE_URL}/github/users/${CACHE_USER}`, {
    headers: { "X-API-Key": __ENV.API_KEY || "" },
  });
  const cacheStatus = res.headers["X-Cache"];

  check(res, {
    "status is 200 or 429": (r) => r.status === 200 || r.status === 429,
  });

  if (res.status === 200 && cacheStatus === "HIT") {
    let waitedForLock = false;
    try {
      waitedForLock = JSON.parse(res.body).waited_for_lock === true;
    } catch (e) {
      // ignore parse errors, treat as immediate hit
    }
    if (waitedForLock) {
      cacheHitAfterLockWaitLatency.add(res.timings.duration);
    } else {
      cacheHitLatency.add(res.timings.duration);
    }
  }
  if (res.status === 429) {
    rateLimitedCount.add(1);
  }

  sleep(0.1);
}

// MISS em taxa constante: o DELETE remove a entrada do cache e o GET logo em
// seguida tem de ser MISS (200). Os usuários vêm da lista SAMPLE_USERS e voltam
// em ciclo, então cada um é buscado na origem a cada ~2 s, sem sobrepor requisições.
export function missConstantRate() {
  const user = SAMPLE_USERS[exec.scenario.iterationInTest % SAMPLE_USERS.length];
  const headers = { "X-API-Key": __ENV.API_KEY || "" };

  // 200 se existia no cache, 404 se não existia; ambos são esperados
  http.del(`${BASE_URL}/github/users/${user}/cache`, null, { headers });

  const res = http.get(`${BASE_URL}/github/users/${user}`, { headers });
  const cacheStatus = res.headers["X-Cache"];

  check(res, { "status is 200": (r) => r.status === 200 });
  check(res, { "X-Cache is MISS": () => cacheStatus === "MISS" });

  if (res.status === 200 && cacheStatus === "MISS") {
    cacheMissLatency.add(res.timings.duration);
  }
}
