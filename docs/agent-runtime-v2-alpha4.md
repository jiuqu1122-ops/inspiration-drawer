# Agent Runtime V2 / DSH alpha.4

The Windows host uses DSH `0.2.3-alpha.4` and its pinned Node `24.22.3` runtime. Session scheduling, JSONL persistence and the run journal live on the desktop. The wallet server remains the authority for provider requests, charging, cancellation and terminal results.

## Storage and compatibility

The native host chooses `<app data>/dsh-runtime-v2/<account hash>/<session hash>`. A Session uses the official persisted SessionData provider and JSONL writer lease. Its SQLite journal records runs, approved context snapshots, original model/task identities, tool dispatch and receipts, and steering acknowledgments. Model/tool output cannot choose a storage path or an account.

This is a separate versioned domain. Existing chat history, library/profile settings and alpha.2 logs are preserved; they are not converted into invented DSH tool events. Unsupported or damaged journal versions fail closed. Rolling back the application leaves this domain intact; an older runtime must not open it for writing.

Each new admitted run uses the current native-approved conversation snapshot. Resuming a Session never implicitly replays an interrupted model request, tool dispatch or pending inbox. Planner, Goal and Todo share the Session and their typed bounded state is validated by Rust before inclusion in the actual wallet request. The product's planning/goal preferences initialize this state; native tool permissions and product approvals remain independent.

## Model transport and accounting

`POST /v1/ai/tasks` accepts `protocolVersion: 2`. The idempotency identity remains the account, task type and request ID. A repeated identity with different payload is rejected; an unchanged payload reuses the original task, including its original protocol version.

`GET /v1/ai/tasks/:taskId/events` replays committed events with `Last-Event-ID: <taskId>:<sequence>`. Event envelopes contain `v`, `taskId`, `attemptId`, decimal `sequence`, `type` and `payload`. Native code validates the stream and forwards bounded events to Node. UI text can appear incrementally. Only the authoritative final native result can authorize tool dispatch; `model.finish` and streamed tool proposals cannot.

Native reconnects query the same task. A disconnect does not cancel a task or create a new paid identity. Each actual POST token and refreshed SSE/poll token must match the account admitted to the local Session. Version 1 tasks retain the polling compatibility path.

The server checkpoints completed provider output with its remaining event tail. Settlement recovery reuses that checkpoint and never invokes the model again. Credit settlement, task result and terminal event commit together; cancellation and finalization arbitrate on the same task. Independent lease fencing rejects a stale worker's writes without changing the public attempt identity.

The server shares one PostgreSQL LISTEN connection per API process. Notifications wake durable replay; a bounded fallback catches missed notifications. It does not allocate a database listener per desktop Session. Task/event limits and retention bound bulky transport storage; expired results keep a small idempotency record.

## Tools, context and actual completion

The reviewed `tool-policies.json` permits up to four independent reads: `app_get_context`, `app_get_ui_snapshot`, `canvas_get_context`, and `canvas_list_installable_skills`. All other tools remain exclusive. A native OS barrier covers physical resources across conversations and accounts; input arguments and SDK metadata cannot widen it. Each actual dispatch first persists its scoped intent. Known terminal results release the intent; cancellation, a broken transport, or unknown execution leaves a durable quarantine. Affected work requires reconciliation before another model request or mutation. Already issued parallel reads can still settle independently.

The main chat composes five context layers: system, conversation, project, task and selected skills. Its manifest records source identities and revisions. Rust validates the exact protected input hash, then budgets the actual messages, selected tool schemas and output reserve immediately before a provider call. Only complete native tool exchanges with authoritative result flags can be archived as data. Every call ID, success/failure, argument/result hash and artifact reference remains in the archive; full receipts remain in the journal. User requirements, current goals/todos, steering and source images are protected. Oversized required input stops before spending instead of silently removing requirements.

`GET /v1/ai/models/context?model=<selected>` provides authenticated, public capacity metadata from explicit canonical/route configuration and exact upstream discovery records. It never derives a window from a model name or pricing tier. Eligible fallback routes use their smallest known capacity; an unknown route makes the shared capacity unknown unless a common declaration covers it. Native caches the result per account and selected model for five minutes. Missing capacity or an old server without the endpoint uses an explicitly labelled 128,000-token application policy. That number is not a claim about the model. Declared windows and the current 1,000,000-token application ceiling are separate. Network/auth failures stop admission. A native account binding prevents an old account's budget from admitting a new account's turn.

Delivery checks consume actual host receipts and re-read the current artifact before completion, including a plain-text final response after tools. File hashes come from native reads, images are decoded, supported Office/PDF/GLTF documents are parsed, and Rhino export/readback retains the existing revision and business acceptance rules. Relative code-write paths resolve only inside the conversation's bound project; media readback also recognizes the host's registered media cache. Missing parsers, media decoders or probes produce an unverified result, not a passing receipt. Supported video validation uses the installed fixed media tools with restricted container readers; validation does not download or install a decoder. Known failures return diagnostics for bounded repair; unknown execution stops for reconciliation. Verification of readable source files does not replace a compiler or project test run.

Desktop, canvas and Rhino conversations share a small host prompt for permissions, billing, file safety, progress and delivery verification. Task-specific context includes the active document and workspace restrictions, explicit skill selections, relevant memory and applicable recovery state. Layout recipes, fixed answer formats and default HTML delivery are absent from the base prompt.

The native host selects authorized schemas each round. Product usage notes travel with the matching tool definition. File tools use the pinned alpha.4 SDK's static read, write and edit guidance. Searches return project skill metadata only when they discover the skill tool. The host keeps catalog metadata out of replayed search receipts. User-selected skill content stays in the data layer. Permission checks, billing, revision checks and receipt verification run independently of prompt text.

## Native file authoring

Desktop document and code authoring now uses the pinned alpha.4 Office skills, `load_workspace_dependencies`, native `read`/`write`/`edit` and `run_command`, followed by `document_render`, `document_convert`, `document_recalculate` and `present`. The default desktop catalog no longer offers the former Rust `create_file` or its fixed presentation templates. Image, GIF, PSD and SVG creation retain their existing product tools.

The Windows package includes the locked Python 3.12.14 runtime and its document, presentation and spreadsheet libraries. It does not depend on a global Python installation. Native supplies the account, project revision, sandbox mode and runtime directory; tool arguments cannot replace them. With no bound project, authoring uses a private account/conversation workspace under the native Session directory. Workspace sandbox preparation errors retain their actual diagnostics; the application does not silently switch to Full or alter a user's project ACL.

Read-only permits reading, dependency discovery, private rendering and presentation of existing files. Writing, editing, shell execution, conversion and recalculation require write permission. Source writes and delivered files receive an immediate native revision readback, and completion reads them again. A successful shell exit alone does not prove a requested document was delivered. Actual `present` HTML snapshots feed the isolated preview; model-written HTML or filenames do not create a delivery receipt.

Document page observations are captured from the actual native render result, decoded as PNG and bound to the admitted account, run, call and complete arguments. Their one-use handoff and exact pixel hashes are checked again on the tool reply. Rendering permits four pages per call with a separate 64-page/24-MiB turn budget. DOCX embedded-image metadata is inspected from its real archive; PDF metadata counts image XObjects invoked by page content, including nested Forms, rather than unused resources or rendered page thumbnails. Unsupported evidence remains unverified.

Stopping a file request targets only its original internal request ID and drains its final receipt. A confirmed terminal response is retained; a deadline or uncertain execution remains unknown and cannot be replayed. Pipe handoff and cancellation waits are bounded, without killing a shared host. A partial JSON frame retains its writer until complete so another conversation cannot splice data into it. Account identity is checked again after asynchronous document readback and immediately before returning the result.

### General files, CAD and media

`present` accepts ordinary files without a suffix whitelist, including empty and extensionless files. General files are limited to 128 MiB; detected media and executable files may reach 512 MiB, with a shared 512-MiB budget for one presentation. Delivery streams from a held source handle. Executable files are downloaded as files and never automatically run. Audio/video cards offer local playback and retain Save if the browser cannot play the codec. The actual Native source path allows a repaired presentation to replace the verification requirement for its own earlier version; another source with the same basename cannot clear that failure.

User file, audio and video attachments are staged in the immutable attachment store. `import_attachment` resolves only an actual user attachment in the current conversation and copies it into the bound workspace before editing. `inspect_cad` and `read_media` can read an attachment ID directly through a Native-private copy. Source versions, ordinary-file rules, account identity and cancellation are checked during import; model-supplied filesystem roots and trusted input paths are discarded. These tools also work in the private conversation workspace when no project is selected.

`inspect_cad` uses separately locked Python 3.12.14 and OCCT 7.9.3 through OCP, rather than a STEP text dump or a mesh conversion. It returns actual BRep validity, solid counts, bounds, volume and a rendered geometry preview. `load_workspace_dependencies` provides `cadPython`, `cadScript` and `cadReadme`; the bundled helper supports STEP read/write, transformations and boolean operations. The helper exports geometric shapes and warns about assembly metadata loss: it does not promise preservation of assembly names, colors, PMI or parametric feature history. The full OCP STEPCAF/XCAF APIs are also present. STEP/STP verification reopens the actual delivered bytes with the geometry kernel and compares their Native SHA.

`read_media` uses the locked local FFmpeg/ffprobe and SenseVoice runtime. It reads metadata, samples up to four timestamped video frames and transcribes speech in a segment of up to 120 seconds. Coverage and the next start position identify unread material; sampled frames are never represented as continuously viewing the whole video, and absent speech is not proof of silence. Local speech recognition supports the configured Chinese, English, Japanese, Korean and Cantonese modes. This is a local tool adapter, not an assertion that every configured model accepts raw video/audio or STEP input. Native `run_command` can edit an imported copy using the returned FFmpeg paths; `preferredVideoEncoder` is `libopenh264` for this fixed build. Explicit foreground commands may run for up to ten minutes. There is no automatic background promotion.

CAD previews and video frames use the same Native-bound, one-use pixel handoff as document pages; audio-only transcription supplies no invented image. Read observations are separate from delivered files. Final media verification parses the container and decodes an actual video frame or audio segment, matching the Native-held file hash. This verifies basic playability, not every frame of a long recording or the semantic correctness of an edit. Unknown file formats can be delivered with byte/hash verification but are not claimed to have a semantic parser.

## MCP connection diagnostics

MCP configuration, connection, discovered tools and permission visibility are separate states. Saving an entry waits for the manager reload before probing. Only a probe explicitly cancelled by a reload may be repeated once; actual tool calls are not repeated. Missing stdio programs and working directories report their concrete preflight failure. Discovery failures and permission filtering are visible in the settings and chat context instead of appearing as an empty successful installation.

Tool calls use the SDK's configured deadline and cancellation signal; the product's former additional 45-second deadline is removed. Timeout, closed connection and cancellation after dispatch remain unknown outcomes. An unavailable server before dispatch remains a known failure. Isolated tests connected the official filesystem MCP through both direct Node and npx and read a real marker file; slow-call, disconnect and cancellation fixtures verify one execution per request. OAuth is not complete: this product still lacks the credentials/authorization services and an end-to-end authorization UI/callback flow.

## Persistent child agents and teams

Native child identities, professional presets, exact paid request IDs and team reports use a separate account/conversation journal. Session names and histories survive a process restart. Restoring a child never automatically replays a pending request. Children inherit the selected model and admitted context budget, have no product tools, and cannot create deeper children. Native journals enforce a shared maximum of 32 child/team model requests per run and eight pending requests; approved team siblings may run concurrently. Results are durable before a renderer delivery can fail. Recovery queries the original wallet identity for each member and preserves unknown outcomes. It never fabricates a task ID or treats an unexecuted proposal as a tool receipt.

## Interruption and recovery

The chat header's **恢复中断的任务** panel inspects the current account/conversation journal. Model recovery queries the original wallet task. Tools require an explicit native confirmation after checking the actual result. Reconciliation neither runs a tool nor submits a model request. A missing cloud record is not proof that a request never executed.

The panel can also select recent desktop/Rhino conversations or a reported blocking conversation. It shows resource quarantines and persisted team members so interrupted work can be reconciled from the desktop without modifying the embedded Rhino panel. Another account's unfinished operation is reported without exposing that account's content.

Requested execution does not require a separate payment confirmation. Wallet balance checks and normal accounting remain in force. In the main desktop chat, an unknown model result automatically triggers up to six authenticated GETs of the original task. A recovered complete result continues that same request. After six unsuccessful lookups, the product policy authorizes a new wallet task, up to five additional tasks per model step. The Native coordinator waits for the Node journal's exact authorization ACK before admitting the next request. The original outcome remains recorded as `acknowledged_unknown`; it is not rewritten as "not executed". Confirmed model results and tool states enter the next approved context as data. Recovered tool proposals are explicitly not execution receipts.

The new attempt uses the SDK's failed-step recovery boundary, with a distinct native provider request ID and task ID. It preserves real incremental streaming, completed tool receipts, prior charges and accepted steering. Failed partial text and unexecuted tool proposals do not enter the new answer. Cancellation, account changes, invalid proof, protocol errors and an exhausted retry budget cannot authorize another task. The renderer only projects these controls; it cannot create another attempt through synthesis or reinterpret a tool output as retry authorization. Known sandbox preparation failures instead persist their not-executed receipt and end the turn.

The backend separately allows an original upstream attempt plus five bounded retries for explicit transient rejection or confirmed connection-before-dispatch failures, shared across routes for the same canonical model. It respects bounded Retry-After waits and cancellation. That per-wallet-task budget is distinct from the desktop's six-query/new-task policy; the two are not a single six-POST ceiling. A rejected 400/422 may still perform the existing optional stream_options compatibility negotiation. Backend changes require deployment; local desktop changes do not update the running server.

On Windows, the local file feature host now uses an account-scoped, application-owned scratch directory outside the bound workspace. A fresh protected directory grants FullControl to the actual user SID, without altering the system TEMP, project ACL or selected sandbox mode. The host receives TEMP/TMP/TMPDIR at startup, and existing hosts rotate only when idle. Real restricted-TEMP regression checks cover an inner workspace write, rejected outer write, concurrent account isolation, Python NamedTemporaryFile and XLSX creation. Python TemporaryDirectory(mode 0700) remains a separately recorded SDK compatibility limit; the sandbox is not weakened to bypass it.

Accepted steering is synced to the native journal before acknowledgment. After a crash, pending steering is supplied to a subsequent run with its original identity. It is marked applied only after the corresponding native model receipt; safe duplicate acknowledgments do not discard content.

Recovery CLI input is bounded to 9 MiB, a proof to 8 MiB, and the status output to 1 MiB. It receives no wallet token and is absent from model tool routes.

When a legacy backend returns 404/405/409 for task events, polling retains the same six-query budget, Native proof slot and account checks. This compatibility path is covered by real HTTP and packaged SDK recovery tests; it must not use the analysis-only poll wrapper that omits a proof destination.

## Packaging and validation

`scripts/build-chat-harness.mjs --preview-root <new directory under src-tauri/target>` stages a complete isolated runtime. CUA alpha.4 is a .NET Framework 4.8 multi-file payload; every manifest-listed file and its SHA must be preserved, including managed dependencies. Primary authoring, CAD and media each have their own locked manifests and bundled libraries. CAD adds 211,499,109 bytes and media adds 473,598,518 bytes before archive compression. The offline preview sealer verifies SDK identity, generated bundles, all exact manifest/file sets, source closure and licenses. Missing, changed, extra, linked or reparse-point files fail sealing and archive verification.

Use the staged runtime explicitly when validating, so an older canonical bundle cannot hide a missing dependency:

```powershell
$env:DSH_TEST_RUNTIME = '<staged runtime>'
cargo +1.98.0 test --manifest-path src-tauri/Cargo.toml --bin inspiration-drawer dsh_turn:: -- --include-ignored
$env:DRAWER_HARNESS_RUNTIME = $env:DSH_TEST_RUNTIME
$env:DRAWER_DSH_TURN_RUNTIME = $env:DSH_TEST_RUNTIME
$env:DRAWER_OFFICE_RUNTIME = $env:DSH_TEST_RUNTIME
& "$env:DSH_TEST_RUNTIME/node.exe" --test scripts/tests/desktop-chat-harness.check.mjs scripts/tests/dsh-turn-worker.check.mjs scripts/tests/harness-office-product.check.mjs
$env:DRAWER_PRIMARY_RUNTIME = Join-Path $env:DSH_TEST_RUNTIME 'primary-runtime'
& "$env:DSH_TEST_RUNTIME/node.exe" --test scripts/tests/dsh-authoring-native.check.mjs scripts/primary-runtime/prepare.check.mjs
$env:DRAWER_CAD_RUNTIME = $env:DSH_TEST_RUNTIME
$env:DRAWER_MEDIA_RUNTIME = Join-Path $env:DSH_TEST_RUNTIME 'media-runtime'
$env:DRAWER_FILE_RUNTIME = $env:DSH_TEST_RUNTIME
& "$env:DSH_TEST_RUNTIME/node.exe" --test scripts/tests/cad-runtime.check.mjs scripts/tests/dsh-media-native.check.mjs scripts/tests/native-file-product.check.mjs
```

This change requires the wallet schema migration before enabling the deployed V2 transport. Local validation does not apply production migrations, publish a desktop release or deploy either repository.
