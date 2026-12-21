# -*- coding: utf-8 -*-
# AUTHOR Local integration
# VERSION 2.0
# Local files transport for KeyShot MCP 1.1.1. No sockets, no child process.
def start_files(lux, original, root):
    import hashlib, json, os, re, secrets, sys, time, types
    from pathlib import Path
    name = "keyshot_mcp_bridge"
    expected = "495978dad5ebed59be1b0f874f3903d312712e81fce11397e562443ce80b5071"
    # Run only the exact reviewed 1.1.1 source, including the packaged variant.
    source = original.read_bytes()
    if hashlib.sha256(source).hexdigest() not in (expected, "__DRAWER_START_SHA256__"):
        raise RuntimeError("Please check the original MCP start.py (version 1.1.1).")
    previous = sys.modules.get(name)
    prev = getattr(previous, "PONT", None)
    if prev and prev.actif:
        if getattr(prev, "file_transport", False) and prev.id_timer:
            print("MCP Files already running. PID", os.getpid())
            return prev
        raise RuntimeError("Finish active tasks and run MCP stop before starting MCP Files.")
    base = types.ModuleType(name)
    base.__file__ = str(original)
    exec(compile(source, str(original), "exec"), base.__dict__)
    if base.BRIDGE_VERSION != "1.1.1":
        raise RuntimeError("Please check the 1.1.1 add-in.")
    # Apply to this in-memory instance only. The desktop downsizes previews.
    base.CAPTURE_MAX = 24 * 1024 * 1024
    root.mkdir(parents=True,exist_ok=True)
    if any(p.lstat().st_file_attributes & 0x400 for p in (root, root.parent)):
        raise RuntimeError("MCP Files requires a regular local directory.")
    marker = root / "current.json"
    if marker.exists():
        import ctypes
        with marker.open("rb") as handle:
            registered = json.loads(handle.read(4096))
        pid = registered.get("pid")
        if type(pid) is int and 0 < pid < 2**32 and pid != os.getpid():
            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel.OpenProcess.restype = ctypes.c_void_p
            process = kernel.OpenProcess(0x1000, False, pid)
            if process:
                kernel.CloseHandle(ctypes.c_void_p(process))
                raise RuntimeError("MCP Files is already registered for another instance. Use MCP stop there first.")
            if ctypes.get_last_error() != 87:  # ERROR_INVALID_PARAMETER for a missing PID
                raise RuntimeError("Cannot verify the previous MCP Files instance.")
    session = secrets.token_hex(16)
    folder = root / session
    folder.mkdir(mode=0o700)

    def atomic(path, data):
        tmp = path.with_name(secrets.token_hex(16)+".part")
        try:
            with tmp.open("xb") as stream:
                stream.write(data)
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
    class FileBridge(base.Pont):
        file_transport = True
        running = False
        def _chemin_fiche(self):
            return str(marker)
        def c_status(self):
            data = super().c_status()
            data.update(transport="user-files-v2",hote=None,port=None)
            return data
        def _envoyer(self, response, requete=None):
            self.response = response
        def tick(self):
            if not self.actif or self.running:
                return
            self.running = True
            try:
                self.compteurs["battements"] += 1
                self._suivre_rendus()
                with os.scandir(folder) as entries:
                    item = next((e.name for e in entries if re.fullmatch(r"[a-f0-9]{32}\.req",e.name)),None)
                if item:
                    self.handle_one(folder / item)
            except Exception as error:
                if time.monotonic() - getattr(self,"reported",0) > 5:
                    self.reported = time.monotonic()
                    self.log.warning("MCP Files: %s",type(error).__name__)
            finally:
                self.running = False
        def handle_one(self, path):
            taken = path.with_suffix(".busy")
            try:
                path.rename(taken)  # Windows: only the caller or the UI can claim it.
            except (FileNotFoundError,PermissionError,FileExistsError):
                return
            try:
                if taken.lstat().st_file_attributes & 0x400 or taken.stat().st_size > base.TRAME_MAX:
                    return
                req = json.loads(taken.read_bytes())
                if req.get("id") != taken.stem or not time.time() < req["expires"] <= time.time() + 301:
                    return
                self.response = None
                self._executer(req)  # Original validation, token check and command dispatch.
                reply = dict(self.response,id=taken.stem)
                encoded = json.dumps(reply,ensure_ascii=False).encode("utf-8")
                if len(encoded)>base.TRAME_MAX:
                    encoded = json.dumps(dict(id=taken.stem,status="error",code="too_large",message="Result exceeds 64 MiB")).encode()
                if time.time()<req["expires"]:
                    atomic(path.with_suffix(".reply"),encoded)
            finally:
                self.response = None
                taken.unlink(missing_ok=True)
        def arreter(self):
            super().arreter()
            try:
                folder.rmdir()  # Leaves any unrelated files untouched.
            except OSError:
                pass
    bridge = FileBridge(lux_module=lux,execute_python=False)
    bridge._lire_config()
    bridge.execute_python_actif = False
    for key in ("stop","reload","execute_python","reset"):
        bridge.commandes.pop(key,None)
    bridge.tid_demarrage = base.tid_courant()
    bridge.demarre_a = time.time()
    bridge.jeton = secrets.token_hex(32)
    bridge.proc = base.TIMERPROC(bridge._battement)
    bridge.id_timer = base._user32.SetTimer(None,0,80,bridge.proc)
    if not bridge.id_timer:
        raise RuntimeError("KeyShot could not set the UI timer.")
    try:
        sys.modules[name] = base
        bridge.actif = True
        base.PONT = bridge  # Keep the callback alive and support stock MCP stop.
        info = dict(version=base.BRIDGE_VERSION,session=session,pid=os.getpid(),jeton=bridge.jeton,
                    transport="user-files-v2",started=time.time())
        atomic(marker,json.dumps(info).encode())
    except BaseException:
        bridge.arreter()
        if previous is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = previous
        raise
    bridge.log.info("MCP Files ready pid=%d; no network listener",os.getpid())
    print("MCP Files ready. PID",os.getpid(),"- stop using MCP stop.")
    return bridge

def _boot_mcp_files():
    from pathlib import Path
    import lux, os
    here = globals().get("__file__")
    if here and Path(here).name.lower() in ("mcp files.py", "mcp files - drawer.py") and Path(here).is_file():
        scripts = Path(here).resolve().parent
    else:
        scripts = Path.home() / "Documents" / "KeyShot Studio" / "Scripts"
        if not (scripts / "MCP start.py").is_file():
            scripts = Path(lux.getKeyShotFolder(lux.FOLDER_SCRIPTS))
    start_files(lux, scripts / "MCP start.py", Path(os.environ["LOCALAPPDATA"]) / "keyshot-mcp" / "stdio-v2")


if __name__ not in ("_ks_files_test_", "<run_path>"):
    _boot_mcp_files()
