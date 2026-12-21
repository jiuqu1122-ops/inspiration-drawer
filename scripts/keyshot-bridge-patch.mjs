import { createHash } from 'node:crypto';

// Adapt ONLY the unpacked 1.1.1 add-in in the build directory. No user files.
// Preserve upstream wire protocol and authentication, including single-client
// execution on the initiating KeyShot thread. The extra backlog absorbs bursts
// while Win32 messages are paused, without dispatching concurrent commands.
const upstream = '495978dad5ebed59be1b0f874f3903d312712e81fce11397e562443ce80b5071';

export function patchKeyshotBridge(bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== upstream) {
    throw new Error('Unrecognized KeyShot MCP start.py. Review the bridge patch before upgrading.');
  }
  let source = bytes.toString('utf8');
  function change(before, after) {
    if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) {
      throw new Error('KeyShot bridge patch anchor missing or ambiguous.');
    }
    source = source.replace(before, () => after);
  }

  change('import ast', 'import errno\nimport ast');
  change('BRIDGE_VERSION = "1.1.1"', `BRIDGE_VERSION = "1.1.1"
DRAWER_BRIDGE_REVISION = "drawer-1"`);
  change('CAPTURE_MAX = 16 * 1024 * 1024', 'CAPTURE_MAX = 24 * 1024 * 1024');
  change('        s.listen(1)', '        s.listen(8)');
  change('        self.demarre_a = time.time()', `        self.demarre_a = time.time()
        self.drawer_started_ns = time.time_ns()
        self.drawer_warning_at = {}
        self.drawer_diagnostic_at = 0
        self.drawer_diagnostic_code = None
        self.compteurs.update(drawer_accepts=0, drawer_accept_errors=0,
                              drawer_last_accept_error=0, drawer_wrong_thread=0)`);
  change('        fiche = {"version": BRIDGE_VERSION,', `        fiche = {"drawer_started_ns": self.drawer_started_ns, "version": BRIDGE_VERSION,`);
  change('    def arreter(self):', `    def _drawer_diagnostic_path(self):
        return os.path.join(self.dossier, "drawer-accept-%d-%d.json" % (os.getpid(), self.port))

    def _drawer_clear_diagnostic(self):
        if getattr(self, "drawer_diagnostic_code", None) is None:
            return
        try:
            os.remove(self._drawer_diagnostic_path())
        except FileNotFoundError:
            pass
        except OSError:
            return
        self.drawer_diagnostic_code = None

    def _drawer_warn(self, event, code):
        now = time.monotonic()
        if now >= self.drawer_warning_at.get(event, 0):
            self.drawer_warning_at[event] = now + 30
            self.log.warning("Drawer bridge %s code=%d", event, code)

    def _drawer_accept_error(self, exc):
        code = getattr(exc, "winerror", None) or exc.errno or 0
        if code in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR, 10035, 10004):
            return
        self.compteurs["drawer_accept_errors"] += 1
        self.compteurs["drawer_last_accept_error"] = code
        self._drawer_warn("accept", code)
        now = time.monotonic()
        if now < self.drawer_diagnostic_at:
            return
        self.drawer_diagnostic_at = now + 1
        path = self._drawer_diagnostic_path()
        tmp = path + "." + uuid.uuid4().hex
        created = False
        try:
            with open(tmp, "x", encoding="utf-8") as f:
                created = True
                json.dump({"started_ns": self.drawer_started_ns, "observed_ns": time.time_ns(),
                           "code": code}, f)
            os.replace(tmp, path)
            self.drawer_diagnostic_code = code
        except OSError:
            if created:
                try:
                    os.remove(tmp)
                except OSError:
                    pass

    def arreter(self):
        self._drawer_clear_diagnostic()`);
  change('        reentrant = self.occupe is not None', `        if tid_courant() != self.tid_demarrage:
            self.compteurs["drawer_wrong_thread"] += 1
            self._drawer_warn("wrong_thread", 0)
            return
        reentrant = self.occupe is not None`);
  change(`            conn, pair = self.ecoute.accept()
        except (BlockingIOError, InterruptedError):
            return
        except OSError:
            return`, `            conn, pair = self.ecoute.accept()
        except OSError as exc:
            self._drawer_accept_error(exc)
            return
        self.compteurs["drawer_accepts"] += 1
        self._drawer_clear_diagnostic()`);
  change('            "mode": "timer" if self.pompe else "manuel",', `            "drawer_revision": DRAWER_BRIDGE_REVISION,
            "mode": "timer" if self.pompe else "manuel",`);

  // KeyShot may execute a script without setting __file__. Never accidentally
  // bootstrap the upstream script when installed side-by-side with the patch.
  change(`    if chemin and os.path.exists(chemin):
        return chemin
    try:
        chemin = os.path.join(lux.getKeyShotFolder(lux.FOLDER_SCRIPTS), "MCP start.py")
        return chemin if os.path.exists(chemin) else None`, `    noms = ("MCP start - Drawer.py", "MCP start.py")
    if chemin and os.path.basename(chemin) in noms and os.path.isfile(chemin):
        return chemin
    try:
        dossier = lux.getKeyShotFolder(lux.FOLDER_SCRIPTS)
        for nom in noms:
            chemin = os.path.join(dossier, nom)
            if os.path.isfile(chemin):
                with open(chemin, encoding="utf-8") as f:
                    if ('DRAWER_BRIDGE_REVISION = "' + DRAWER_BRIDGE_REVISION + '"') in f.read(4096):
                        return chemin
        return None`);
  change(`        if getattr(ancien, "BRIDGE_VERSION", None) == BRIDGE_VERSION:
            print("Pont KeyShot déjà actif sur %s:%s (version %s)." % (HOTE, ancien_pont.port, BRIDGE_VERSION))
            return
        print("Arrêt du pont version %s, remplacé par %s." % (ancien.BRIDGE_VERSION, BRIDGE_VERSION))
        ancien_pont.arreter()`, `        print("KeyShot bridge already active (%s). Run MCP stop before changing bridges."
              % getattr(ancien, "DRAWER_BRIDGE_REVISION", "original"))
        return`);
  change('    print("Pont KeyShot actif sur', '    print("KeyShot bridge " + DRAWER_BRIDGE_REVISION)\n    print("Pont KeyShot actif sur');
  return source;
}
