"""GITHUB_TOKEN opcional: header Authorization só quando há token, e o token nunca vaza."""

import httpx

import app.core.github_client as github_client

TOKEN = "ghp_token_de_teste_123"
USER_JSON = {"login": "octocat", "id": 1}


def _capturar_requisicoes(monkeypatch) -> list[httpx.Request]:
    """Troca o transporte do httpx por um que registra cada requisição e responde 200."""
    capturadas: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        capturadas.append(request)
        return httpx.Response(200, json=USER_JSON)

    real_async_client = httpx.AsyncClient

    def async_client_com_resposta_falsa(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(github_client.httpx, "AsyncClient", async_client_com_resposta_falsa)
    return capturadas


async def test_com_token_envia_authorization_bearer(monkeypatch):
    monkeypatch.setattr(github_client, "GITHUB_TOKEN", TOKEN)
    capturadas = _capturar_requisicoes(monkeypatch)

    await github_client.fetch_github_user("octocat")

    assert len(capturadas) == 1
    assert capturadas[0].headers["Authorization"] == f"Bearer {TOKEN}"


async def test_sem_token_nao_envia_header_authorization(monkeypatch):
    monkeypatch.setattr(github_client, "GITHUB_TOKEN", None)
    capturadas = _capturar_requisicoes(monkeypatch)

    await github_client.fetch_github_user("octocat")

    assert len(capturadas) == 1
    assert "authorization" not in {nome.lower() for nome in capturadas[0].headers}
    assert capturadas[0].headers["Accept"] == "application/vnd.github+json"


async def test_token_nao_aparece_na_resposta_nem_nas_chaves_do_cache(
    make_client, fake_redis, monkeypatch
):
    monkeypatch.setattr(github_client, "GITHUB_TOKEN", TOKEN)
    _capturar_requisicoes(monkeypatch)
    client = make_client()

    response = await client.get("/github/users/octocat")

    assert response.status_code == 200
    assert TOKEN not in response.text
    assert TOKEN not in response.headers.values()
    for chave in await fake_redis.keys("*"):
        assert TOKEN not in chave
        assert TOKEN not in str(await fake_redis.get(chave))
