"""Exercise the packaged bridge on its own ephemeral loopback port, with a fake lux module."""
import asyncio
import ctypes
import json
import os
import runpy
import socket
import sys
import tempfile
import time
import types
from concurrent.futures import ThreadPoolExecutor
from ctypes import wintypes
from pathlib import Path
from unittest.mock import Mock, patch


def pump(job):
    start = time.monotonic()
    msg = wintypes.MSG()
    while not job.done() and time.monotonic() - start < 15:
        while ctypes.windll.user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 1):
            ctypes.windll.user32.DispatchMessageW(ctypes.byref(msg))
        time.sleep(.002)
    return job.result(1)


def check_bootstrap(addin, script, folder):
    # Old and new scripts may coexist. Running the new one must not replace a live bridge.
    old = types.SimpleNamespace(PONT=types.SimpleNamespace(actif=True), BRIDGE_VERSION="1.1.1")
    module = addin["NOM_MODULE"]
    with patch.dict(sys.modules, {module: old}), patch("builtins.print") as notice:
        addin["_amorcer"]()
        assert "MCP stop" in notice.call_args.args[0] and sys.modules[module] is old
    legacy = folder / "MCP start.py"
    alongside = folder / "MCP start - Drawer.py"
    legacy.write_text("raise AssertionError('wrong bridge')", encoding="utf8")
    alongside.write_bytes(script.read_bytes())
    locate = addin["_chemin_source"]
    lux = types.SimpleNamespace(FOLDER_SCRIPTS=1, getKeyShotFolder=lambda _: str(folder))
    with patch.dict(locate.__globals__, {"__file__": None, "lux": lux}):
        assert locate() == str(alongside)
        alongside.unlink()
        assert locate() is None
        legacy.write_bytes(script.read_bytes())
        assert locate() == str(legacy)


def check_errors(api, pool, launcher, folder, server):
    from keyshotmcp.tools.scene import keyshot_status
    from mcp.server.fastmcp.exceptions import ToolError
    counters = api.compteurs
    diagnostic = Path(api._drawer_diagnostic_path())
    log = folder / "pont.log"
    session = launcher["_bridge_session"]()
    accept_error = launcher["_accept_error"]
    assert session and session[-1] == api.drawer_started_ns

    # A normal empty listener is not an error and must never flood the log.
    for _ in range(60):
        api.tick()
    assert counters["drawer_accept_errors"] == 0 and not diagnostic.exists()
    assert "Drawer bridge" not in log.read_text(encoding="utf8")
    pool.submit(api.tick).result(1)
    assert counters["drawer_wrong_thread"] == 1

    # Inject WSAEACCES at accept() only. Use a real TCP client and real Win32 timer.
    denied = ctypes.WinError(10013, "private " + api.jeton)
    before = time.time_ns()
    with patch.object(api, "ecoute", types.SimpleNamespace(accept=Mock(side_effect=denied))):
        try:
            pump(pool.submit(asyncio.run, server.mcp.call_tool("get_scene_info", {})))
            raise AssertionError("scene query unexpectedly succeeded")
        except ToolError as exc:
            assert str(exc) == "Error executing tool get_scene_info: KEYSHOT_BRIDGE_ACCEPT_ERROR: 10013"
    assert 9 <= (time.time_ns() - before) / 1e9 < 15
    assert counters["drawer_accept_errors"] > 1 and counters["drawer_last_accept_error"] == 10013
    lines = log.read_text(encoding="utf8")
    assert lines.count("Drawer bridge accept code=10013") == 1 and api.jeton not in lines
    record = json.loads(diagnostic.read_bytes())
    assert set(record) == {"started_ns", "observed_ns", "code"} and all(type(n) is int for n in record.values())
    assert accept_error(session, before) == 10013
    assert accept_error(session, time.time_ns()) is None
    assert accept_error((*session[:-1], session[-1] + 1), before) is None
    for invalid in ({"started_ns": 1}, {"code": "10013 private"}, {"observed_ns": 0},
                    {"observed_ns": time.time_ns() + 60_000_000_000}, {"code": 10035}):
        diagnostic.write_text(json.dumps({**record, **invalid}), encoding="utf8")
        assert accept_error(session, before) is None
    diagnostic.write_text(json.dumps(record), encoding="utf8")
    assert json.loads(pump(pool.submit(keyshot_status)))["drawer_revision"] == "drawer-1"
    assert not diagnostic.exists()
    # An existing upstream 1.1.1 registration has no Drawer diagnostics fields.
    registration = Path(api._chemin_fiche())
    legacy = json.loads(registration.read_bytes())
    legacy.pop("drawer_started_ns")
    registration.write_text(json.dumps(legacy), encoding="utf8")
    assert launcher["_bridge_session"]() is None
    assert json.loads(pump(pool.submit(keyshot_status)))["keyshot_version"] == "fixture"

    # A brief pump stall should not fill the old one-slot backlog. Keep single-client execution.
    queued = []
    try:
        for _ in range(5):
            queued.append(socket.create_connection(("127.0.0.1", api.port), timeout=3))
    finally:
        for sock in queued:
            sock.close()
    for _ in range(10):
        api.tick()
    assert api.client is None
    api.ecoute.close()
    api.tick()
    assert counters["drawer_last_accept_error"] == 10038


def check(root, temp):
    os.environ["KEYSHOT_MCP_FICHE"] = str(temp / "pont-actif.json")
    os.environ["LOCALAPPDATA"] = str(temp)
    os.environ["KEYSHOT_MCP_TIMEOUT"] = "60"
    launcher = runpy.run_path(str(root / "launch.py"))
    from keyshotmcp import server
    from keyshotmcp.tools.scene import keyshot_status

    script = root / "keyshotmcp" / "addin" / "MCP start.py"
    addin = runpy.run_path(str(script))
    check_bootstrap(addin, script, temp)
    fake_lux = types.SimpleNamespace(getKeyShotDisplayVersion=lambda: "fixture")
    api = addin["Pont"](lux_module=fake_lux, port=0, dossier=str(temp))
    writes = []

    def fake_write():
        writes.append("attempted")
        raise addin["ErreurCommande"]("fixture", "expected failure")

    api.commandes["fixture_write"] = fake_write
    api.demarrer()
    connect = socket.create_connection
    opened = []

    def loopback(address, *args, **kwargs):
        assert address == ("127.0.0.1", api.port)
        sock = connect(address, *args, **kwargs)
        opened.append(sock)
        return sock

    async def discover():
        mcp = server.mcp._mcp_server
        async with mcp.lifespan(mcp):
            assert len(await server.mcp.list_tools()) == 33
        assert not opened, "discovery must not take KeyShot's sole connection"

    def check_sessions():
        other = launcher["DrawerConnection"]()
        for _ in range(3):
            assert json.loads(keyshot_status())["keyshot_version"] == "fixture"
            assert opened[-1].fileno() == -1
            assert other.appeler("status", lecture=True)["keyshot_version"] == "fixture"
            assert opened[-1].fileno() == -1
        with ThreadPoolExecutor(2) as callers:
            results = [callers.submit(keyshot_status) for _ in range(2)]
            assert all(json.loads(result.result())["keyshot_version"] == "fixture" for result in results)
        try:
            server.get_connection().appeler("fixture_write")
            raise AssertionError("failed write was accepted")
        except server.ErreurPont as exc:
            assert exc.code == "fixture"
        assert writes == ["attempted"] and opened[-1].fileno() == -1
        # A refused connection is distinct from a busy bridge and a missing timer.
        with patch.object(socket, "create_connection", side_effect=ConnectionRefusedError("WinError 10061")) as refused:
            try:
                keyshot_status()
                raise AssertionError("unexpected status after refused connection")
            except server.PontIndisponible as exc:
                assert "10061" in str(exc)
            assert refused.call_count == 1
        assert json.loads(keyshot_status())["keyshot_version"] == "fixture"

    try:
        with patch.object(socket, "create_connection", loopback), ThreadPoolExecutor(1) as pool:
            pool.submit(asyncio.run, discover()).result(5)
            # Keep the initiating thread alive but deliberately stop pumping WM_TIMER.
            start = time.monotonic()
            try:
                pool.submit(keyshot_status).result(15)
                raise AssertionError("status received without a message pump")
            except server.ErreurPont as exc:
                assert exc.code == "delai"
            assert 9 <= time.monotonic() - start < 15
            assert api.compteurs["battements"] == 0 and api.compteurs["commandes"] == 0
            assert len(opened) == 1 and opened[0].fileno() == -1

            # Resume the real Windows timer. A late response cannot satisfy the next call.
            pump(pool.submit(check_sessions))
            assert api.compteurs["battements"] > 0 and api.compteurs["commandes"] == 10
            assert len(opened) == 11 and all(sock.fileno() == -1 for sock in opened)
            check_errors(api, pool, launcher, temp, server)
    finally:
        api.arreter()
        for handler in list(api.log.handlers):
            api.log.removeHandler(handler)
            handler.close()
    assert not list(temp.glob("drawer-accept-*.json"))


def check_files(root, temp):
    files = root / "keyshotmcp" / "addin" / "MCP Files.py"
    if not files.is_file():  # Legacy package
        return
    from keyshotmcp import server
    from keyshotmcp.tools.scene import keyshot_status, get_scene_info

    os.environ.pop("KEYSHOT_MCP_FICHE", None)
    folder = temp / "keyshot-mcp" / "stdio-v2"
    lux = types.SimpleNamespace(getSceneInfo=lambda: {"objects": 0, "render_width": 3840})
    start = runpy.run_path(str(files))["start_files"]
    with patch.object(socket, "create_connection", side_effect=AssertionError("unexpected TCP")), ThreadPoolExecutor(1) as pool:
        for _ in range(2):
            bridge = start(lux, files.with_name("MCP start.py"), folder)
            try:
                assert json.loads(pump(pool.submit(keyshot_status)))["transport"] == "user-files-v2"
                assert json.loads(pump(pool.submit(get_scene_info)))["objects"] == 0
                writes = []
                bridge.commandes["fixture_write"] = lambda: writes.append(1)
                # Pause the pump until the caller has withdrawn its request.
                try:
                    pool.submit(server.get_connection().appeler, "fixture_write", {}, 0.25).result(2)
                    raise AssertionError("write ran without a UI message pump")
                except server.PontIndisponible as exc:
                    assert str(exc) == "KEYSHOT_FILES_EXPIRED"
                assert json.loads(pump(pool.submit(keyshot_status)))["lux"] is True
                assert not writes and not list(folder.glob("*/*.req"))
            finally:
                bridge.arreter()
                for handler in list(bridge.log.handlers):
                    bridge.log.removeHandler(handler)
                    handler.close()
            assert not (folder / "current.json").exists()


with tempfile.TemporaryDirectory(prefix="ks-bridge-fixture-") as directory:
    check(Path(sys.argv[1]).resolve(), Path(directory))
    check_files(Path(sys.argv[1]).resolve(), Path(directory))
