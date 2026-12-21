import asyncio

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from server.app.integrations import webdav
from server.app.integrations.common import build_folder_tree
from server.tests.test_external_drives import USER, api


@pytest.mark.parametrize("address", [
    "127.0.0.1", "127.255.255.254", "::1", "::ffff:127.0.0.1", "10.0.0.1",
    "172.16.0.1", "192.168.1.1", "100.64.0.1", "169.254.169.254", "fe80::1",
    "fc00::1", "0.0.0.1", "0.0.0.0", "ff02::1", "224.0.0.1", "192.0.2.1",
    "198.18.0.1", "240.0.0.1", "255.255.255.255",
])
def test_webdav_rejects_non_global_ip_literals(address):
    with pytest.raises(ValueError):
        webdav.validate_webdav_url(f"http://[{address}]/" if ":" in address else f"http://{address}/",
                                   resolve_dns=False)


def test_webdav_dns_validation_checks_every_ipv4_and_ipv6_answer(monkeypatch):
    monkeypatch.setattr(webdav.socket, "getaddrinfo", lambda *args, **kwargs: [
        (webdav.socket.AF_INET, webdav.socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80)),
        (webdav.socket.AF_INET6, webdav.socket.SOCK_STREAM, 6, "", ("::1", 80, 0, 0)),
    ])
    with pytest.raises(ValueError, match="non-public"):
        webdav.validate_webdav_url("http://example.test/", resolve_dns=True)


def test_webdav_redirect_to_private_ip_is_rejected_and_cross_origin_auth_is_stripped():
    requests = []

    def private_redirect(request):
        requests.append(request)
        return httpx.Response(302, headers={"Location": "http://127.0.0.1/secret"})

    transport = httpx.MockTransport(private_redirect)
    with pytest.raises(HTTPException) as error:
        asyncio.run(webdav._request("https://public.example.test/file", "GET", transport=transport,
                                    headers={}, auth=None))
    assert error.value.status_code == 502
    assert len(requests) == 1

    requests.clear()

    def public_redirect(request):
        requests.append(request)
        if request.url.host == "public.example.test":
            return httpx.Response(302, headers={"Location": "https://cdn.example.test/file"})
        return httpx.Response(200, content=b"ok")

    transport = httpx.MockTransport(public_redirect)
    client, response, is_async = asyncio.run(webdav._request(
        "https://public.example.test/file", "GET", transport=transport,
        headers={"Authorization": "Bearer secret"}, auth=None,
    ))
    assert response.status_code == 200
    assert "authorization" not in requests[1].headers
    asyncio.run(webdav._close_upstream(client, response, is_async))


def test_real_webdav_request_pins_dns_result_and_preserves_tls_hostname(monkeypatch):
    resolutions = []

    def resolve(host, port, **kwargs):
        resolutions.append((host, port, kwargs.get("family")))
        return [(webdav.socket.AF_INET, webdav.socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

    monkeypatch.setattr(webdav.socket, "getaddrinfo", resolve)
    observed = []

    def send(_client, request, stream=False, **kwargs):
        observed.append(request)
        return httpx.Response(200, content=b"ok", request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    client, response, is_async = asyncio.run(webdav._request(
        "https://files.example.test:8443/path", "GET", transport=None, headers={}, auth=None,
    ))
    request, = observed
    assert request.url.host == "93.184.216.34"
    assert request.url.port == 8443
    assert request.headers["host"] == "files.example.test:8443"
    assert request.extensions["sni_hostname"] == b"files.example.test"
    assert resolutions == [("files.example.test", 8443, webdav.socket.AF_UNSPEC)]
    assert not is_async
    asyncio.run(webdav._close_upstream(client, response, is_async))


def test_defusedxml_rejects_utf16_doctype_and_entity():
    xml = """<?xml version='1.0' encoding='UTF-16'?>
    <!DOCTYPE x [<!ENTITY e SYSTEM 'file:///etc/passwd'>]>
    <d:multistatus xmlns:d='DAV:'>&e;</d:multistatus>""".encode("utf-16")
    with pytest.raises(HTTPException) as error:
        webdav._parse_multistatus(xml, "/")
    assert error.value.status_code == 502


def test_propfind_body_cap_closes_oversized_response():
    transport = httpx.MockTransport(lambda request: httpx.Response(
        207, content=b"x" * (webdav._PROPFIND_MAX_BYTES + 1), request=request,
    ))

    async def run():
        client, response, is_async = await webdav._request(
            "http://nas.example.test/", "PROPFIND", transport=transport, headers={}, auth=None,
        )
        with pytest.raises(HTTPException) as error:
            await webdav._read_response_limited(client, response, is_async, webdav._PROPFIND_MAX_BYTES)
        assert error.value.status_code == 502
        assert response.is_closed

    asyncio.run(run())


def test_webdav_direct_link_endpoint_returns_only_metadata_and_is_owner_scoped(api):
    created = api.client.post("/api/integrations/webdav/connections", headers=USER, json={
        "label": "NAS", "base_url": "http://nas.test/root", "username": "reader", "password": "fixture-password",
    })
    assert created.status_code == 201
    conn_id = created.json()["id"]
    result = api.client.post(f"/api/integrations/webdav/{conn_id}/direct-link", headers=USER,
                             json={"path": "/movie.mp4"})
    assert result.status_code == 200, result.text
    assert result.headers["cache-control"] == "private, no-store"
    payload = result.json()
    assert payload["url"] == "http://nas.test/root/movie.mp4"
    assert payload["filename"] == "movie.mp4"
    assert payload["content_type"] == "video/mp4"
    assert payload["size"] is None
    assert payload["headers"]["Authorization"].startswith("Basic ")

    alias = api.client.post("/api/integrations/webdav/direct-link", headers=USER,
                            json={"conn_id": conn_id, "path": "/movie.mp4"})
    assert alias.status_code == 200
    assert alias.json() == payload
    assert api.client.post(f"/api/integrations/webdav/{conn_id}/direct-link", headers={
        "Authorization": "Bearer owner-token",
    }, json={"path": "/movie.mp4"}).status_code == 404


def test_webdav_tree_get_and_post_return_normalized_recursive_listing(api):
    created = api.client.post("/api/integrations/webdav/connections", headers=USER, json={
        "label": "NAS", "base_url": "http://nas.test/root",
    })
    conn_id = created.json()["id"]
    get_result = api.client.get(f"/api/integrations/webdav/{conn_id}/tree?path=%2F&max_depth=8&max_items=500",
                                headers=USER)
    post_result = api.client.post(f"/api/integrations/webdav/{conn_id}/tree", headers=USER,
                                  json={"path": "/", "max_depth": 8, "max_items": 500})
    assert get_result.status_code == 200, get_result.text
    assert post_result.status_code == 200, post_result.text
    assert get_result.json() == post_result.json()
    result = get_result.json()
    assert result["provider"] == "webdav"
    assert result["root_path"] == "/"
    assert result["folders"] == ["", "目录"]
    video = next(file for file in result["files"] if file["name"] == "视频.mp4")
    assert video["content_type"] == "video/mp4"


def test_recursive_tree_builder_bounds_depth_items_and_cycles():
    calls = []

    async def nested(path):
        calls.append(path)
        if path == "/":
            return [
                {"name": "folder", "path": "/folder", "is_dir": True},
                {"name": "top.mp4", "path": "/top.mp4", "is_dir": False},
            ]
        if path == "/folder":
            return [
                {"name": "child", "path": "/folder/child", "is_dir": True},
                {"name": "nested.pdf", "path": "/folder/nested.pdf", "is_dir": False},
            ]
        return [{"name": "deep.docx", "path": "/folder/child/deep.docx", "is_dir": False}]

    result = asyncio.run(build_folder_tree("webdav", "/", nested, max_depth=8, max_items=500))
    assert [entry["relative_path"] for entry in result["files"]] == [
        "folder/child/deep.docx", "folder/nested.pdf", "top.mp4",
    ]
    assert result["folders"] == ["", "folder", "folder/child"]
    assert calls == ["/", "/folder", "/folder/child"]

    depth_limited = asyncio.run(build_folder_tree("webdav", "/", nested, max_depth=1, max_items=500))
    assert depth_limited["truncated"] is True
    item_limited = asyncio.run(build_folder_tree("webdav", "/", nested, max_depth=8, max_items=2))
    assert item_limited["truncated"] is True

    cycle_calls = []

    async def cycle(path):
        cycle_calls.append(path)
        return [{"name": "loop", "path": "/", "is_dir": True}]

    cycle_result = asyncio.run(build_folder_tree("webdav", "/", cycle))
    assert cycle_calls == ["/"]
    assert cycle_result["folders"] == ["", "loop"]
    assert cycle_result["truncated"] is False
