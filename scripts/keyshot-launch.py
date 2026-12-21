"""Run the packaged server with the application's isolated Python."""
import json
import os
import secrets
from pathlib import Path
import re
import sys
import threading
import time

root = Path(__file__).resolve().parent
sys.path[:0] = [str(root), str(root / "win32"), str(root / "win32/lib"), str(root / "Pythonwin")]
import pywin32_bootstrap
from keyshotmcp import server
from keyshotmcp.cli import main
from keyshotmcp.tools import rendu
from mcp.server.lowlevel.server import lifespan as idle_lifespan

_FILE_REJECTIONS = frozenset("""
    jeton occupe commande_inconnue parametres protocole exception camera capture chemin_refuse
    desactive enregistrement existe geometrie_deplacee indisponible introuvable lux_absent
    metadonnees minuterie modifications_en_cours noeud original_protege port_occupe renommage
    sans_fichier vue_non_enregistree
""".split())


def _read_small_record(path):
    try:
        with path.open("rb") as handle:
            data = handle.read(4097)
        record = json.loads(data) if len(data) <= 4096 else None
        return record if isinstance(record, dict) else {}
    except (OSError, ValueError, RecursionError):
        return {}


def _bridge_session():
    registration = Path(server.chemin_fiche())
    marker = _read_small_record(registration)
    pid, port, started = (marker.get(key) for key in ("pid", "port", "drawer_started_ns"))
    if (marker.get("hote") == "127.0.0.1" and type(pid) is int and 0 < pid < 2**32
            and type(port) is int and 0 < port <= 65535 and type(started) is int and started > 0):
        return registration.parent, pid, port, started
    return None


def _accept_error(session, request_ns):
    # Never pass through log lines, registration contents or a previous session's error.
    if session is None or session != _bridge_session():
        return None
    folder, pid, port, started = session
    record = _read_small_record(folder / f"drawer-accept-{pid}-{port}.json")
    code, observed = record.get("code"), record.get("observed_ns")
    now = time.time_ns()
    if (record.get("started_ns") == started and type(code) is int and 10000 <= code <= 11999
            and code not in (10004, 10035) and type(observed) is int
            and max(started, request_ns, now - 15_000_000_000) <= observed <= now
            and server.processus_vivant(pid)):
        return code
    return None


def _check_path(path):
    # Do not send scene data or tokens through junctions or symbolic links.
    if path.lstat().st_file_attributes & 0x400:  # FILE_ATTRIBUTE_REPARSE_POINT
        raise server.PontIndisponible("KEYSHOT_FILES_REGISTRATION")


def _files_session():
    # An explicit upstream registration remains authoritative.
    if os.environ.get("KEYSHOT_MCP_FICHE") or not os.environ.get("LOCALAPPDATA"):
        return None
    folder = Path(os.environ["LOCALAPPDATA"]) / "keyshot-mcp" / "stdio-v2"
    marker = folder / "current.json"
    try:
        for path in (folder.parent, folder, marker):
            _check_path(path)
    except FileNotFoundError:
        return None
    except OSError:
        raise server.PontIndisponible("KEYSHOT_FILES_ACCESS") from None
    record = _read_small_record(marker)
    pid, session, token = (record.get(key) for key in ("pid", "session", "jeton"))
    if (record.get("transport") != "user-files-v2" or record.get("version") != "1.1.1"
            or type(pid) is not int or not 0 < pid < 2**32
            or not isinstance(session, str) or not re.fullmatch("[a-f0-9]{32}", session)
            or not isinstance(token, str) or not re.fullmatch("[a-f0-9]{64}", token)):
        raise server.PontIndisponible("KEYSHOT_FILES_REGISTRATION")
    if not server.processus_vivant(pid):
        if Path(server.chemin_fiche()).is_file():
            return None  # A prior KeyShot session exited without running MCP stop.
        raise server.PontIndisponible("KEYSHOT_FILES_STALE")
    try:
        _check_path(folder / session)
    except OSError:
        raise server.PontIndisponible("KEYSHOT_FILES_REGISTRATION") from None
    return folder / session, pid, token


def _discard(path):
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _files_call(session, command, params, deadline):
    folder, _, token = session
    request_id = secrets.token_hex(16)
    temp = folder / (request_id + ".part")
    request = temp.with_suffix(".req")
    reply = temp.with_suffix(".reply")
    args = {key: value for key, value in (params or {}).items() if value is not None}
    payload = {"id": request_id, "type": command, "params": args, "token": token,
               "expires": time.time() + (deadline - time.monotonic())}
    dispatched = False
    try:
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        if len(body) > server.TRAME_MAX:
            raise server.PontIndisponible("KEYSHOT_FILES_SIZE")
        with temp.open("xb") as handle:
            handle.write(body)
        if _files_session() != session or time.monotonic() >= deadline:
            raise server.PontIndisponible("KEYSHOT_FILES_STALE")
        temp.rename(request)
        dispatched = True
        next_check = time.monotonic() + 0.5
        while True:
            now = time.monotonic()
            if now >= deadline:
                # Unlink competes with KeyShot's atomic .req -> .busy claim.
                # Only a successful unlink proves that execution never began.
                try:
                    request.unlink()
                except OSError:
                    raise server.PontIndisponible("KEYSHOT_FILES_TIMEOUT") from None
                raise server.PontIndisponible("KEYSHOT_FILES_EXPIRED")
            if now >= next_check:
                if _files_session() != session:
                    raise server.PontIndisponible("KEYSHOT_FILES_LOST")
                next_check = now + 0.5
            try:
                _check_path(reply)
                with reply.open("rb") as handle:
                    raw = handle.read(server.TRAME_MAX + 1)
                break
            except FileNotFoundError:
                time.sleep(min(0.04, deadline - now))
        if len(raw) > server.TRAME_MAX:
            raise server.PontIndisponible("KEYSHOT_FILES_PROTOCOL")
        response = json.loads(raw)
        if not isinstance(response, dict) or response.get("id") != request_id:
            raise server.PontIndisponible("KEYSHOT_FILES_PROTOCOL")
        if response.get("status") == "success" and "result" in response:
            return response["result"]
        if response.get("status") == "error":
            code = response.get("code")
            if code == "too_large":
                raise server.PontIndisponible("KEYSHOT_FILES_PROTOCOL")
            if not isinstance(code, str) or code not in _FILE_REJECTIONS:
                code = "erreur"
            raise server.ErreurPont(code, "KEYSHOT_FILES_REJECTED")
        raise server.PontIndisponible("KEYSHOT_FILES_PROTOCOL")
    except server.PontIndisponible as error:
        if dispatched and str(error) not in ("KEYSHOT_FILES_TIMEOUT", "KEYSHOT_FILES_EXPIRED", "KEYSHOT_FILES_PROTOCOL"):
            raise server.PontIndisponible("KEYSHOT_FILES_LOST") from None
        raise
    except OSError:
        raise server.PontIndisponible("KEYSHOT_FILES_LOST" if dispatched else "KEYSHOT_FILES_ACCESS") from None
    except (ValueError, TypeError, RecursionError, OverflowError):
        raise server.PontIndisponible("KEYSHOT_FILES_PROTOCOL" if dispatched else "KEYSHOT_FILES_INVALID") from None
    finally:
        _discard(temp)
        if dispatched:
            _discard(request)
            _discard(reply)


class DrawerConnection:
    """Keep the single-client KeyShot bridge available to other idle MCP sessions."""

    def __init__(self):
        self.lock = threading.Lock()

    def appeler(self, commande, params=None, delai=None, lecture=False):
        if commande in ("status", "get_scene_info", "render_status") and lecture and delai is None:
            delai = min(server.DELAI_S, 10.0)
        session = _files_session()
        if session:
            timeout = max(0.001, min(300.0, delai or server.DELAI_S))
            deadline = time.monotonic() + timeout
            if not self.lock.acquire(timeout=min(2.0, timeout)):
                raise server.PontIndisponible("KEYSHOT_FILES_BUSY")
            try:
                return _files_call(session, commande, params, deadline)
            finally:
                self.lock.release()
        if not _read_small_record(Path(server.chemin_fiche())):
            raise server.PontIndisponible("Pont KeyShot introuvable.")
        with self.lock:
            connection = server.KeyShotConnection()
            request_ns = time.time_ns()
            session = _bridge_session()
            try:
                return connection.appeler(commande, params, delai=delai, lecture=lecture)
            except (server.PontIndisponible, server.ErreurPont) as error:
                if isinstance(error, server.PontIndisponible) or error.code == "delai":
                    code = _accept_error(session, request_ns)
                    if code is not None:
                        raise server.PontIndisponible(f"KEYSHOT_BRIDGE_ACCEPT_ERROR: {code}") from None
                raise
            finally:
                connection.fermer()


# The pinned keyshot-mcp 1.1.1 probes on startup and holds the only socket.
# FastMCP 1.30.0 already wrapped that hook. Use its standard idle lifespan
# so tools/list works without even opening KeyShot's local registration file.
server.mcp._mcp_server.lifespan = idle_lifespan
server._connexion = DrawerConnection()
# Match the desktop image projector. Full-resolution originals stay on disk.
rendu.IMAGE_MAX = 24 * 1024 * 1024

if __name__ == "__main__":
    raise SystemExit(main())
