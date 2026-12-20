import { describe, expect, it } from 'vitest';
import { classifyOfficialRhinoFailure, nativePythonFailure, officialRhinoGeometryFailure, STAGE_FAILURE_MARK, readableRhinoMcpFailure, rhinoDiagnosticText, rhinoGeometryFailureExplanation } from './rhinoErrorDiagnostic';
import { isConfirmedRhinoScriptFailure, RhinoNativeMcpToolError, rhinoScriptFailureExplanation } from './rhinoScriptPreflight';
const receipt = 'RhinoNativeMcpToolError: '+JSON.stringify({error:'Failed',message:"name 'System' is not defined"})+'\n'+JSON.stringify({stdout:'',stderr:'Traceback (most recent call last):\r\n  File "file:///C:/fixture/script.py", line 65, in <module>\r\nNameError: name \'System\' is not defined\r\n'});
describe('readable native MCP diagnostics without changing raw receipts',()=>{
 it('decodes mixed JSON, escaping and nested exceptions from the reported failure',()=>{
  const original=receipt;const encoded=receipt.replace(/'/g,'\\u0027').replace(/</g,'\\u003C').replace(/>/g,'\\u003E');
  const result=rhinoDiagnosticText(encoded);expect(result).toContain("name 'System' is not defined");expect(result).not.toContain('\\u0027');expect(receipt).toBe(original);
  const readable=rhinoScriptFailureExplanation(encoded)!;expect(readable).toContain('System');expect(readable).toContain('import System');expect(readable).toContain('65');expect(readable).not.toContain('Traceback');expect(readable).not.toContain('C:/');
 });
 it('shows a concise exception and line, keeping raw stack paths out of the main reply',()=>{
  const result=readableRhinoMcpFailure(receipt);expect(result).toContain("NameError: name 'System' is not defined");expect(result).toContain('65');expect(result).not.toContain('file:///');expect(result).not.toContain('stdout');
 });
 it('handles nested content and malformed JSON without throwing or executing HTML',()=>{
  const result=rhinoDiagnosticText({error:{message:'Bad argument',details:[{text:'<script>never executed</script>'}]}});expect(result).toContain('Bad argument');expect(result).toContain('<script>');expect(()=>readableRhinoMcpFailure('broken {')).not.toThrow();
 });
 it('does not blame a missing import for timeouts or arbitrary text',()=>{
  expect(rhinoScriptFailureExplanation('Timeout: outcome unknown')).toBeUndefined();expect(readableRhinoMcpFailure(new Error('Timeout: outcome unknown'))).toContain('Timeout');
 });
});

it('explains the reported escaped PipeCapMode receipt with the Python 3 spelling and no replay', () => {
  const traceback = 'Traceback (most recent call last):\n  File "file:///C:/fixture/script.py", line 2, in <module>\nAttributeError: type object \'PipeCapMode\' has no attribute \'None\'';
  const receipt = 'RhinoNativeMcpToolError: ' + JSON.stringify({ error: 'Failed', message: "type object 'PipeCapMode' has no attribute 'None'" })
    + '\n' + JSON.stringify({ stdout: '', stderr: traceback });
  const encoded = receipt.replace(/'/g, '\\u0027');
  const explanation = rhinoScriptFailureExplanation(encoded)!;
  expect(explanation).toContain('rg.PipeCapMode.NONE');
  expect(explanation).toContain('compat.ENUM_NONE');
  expect(explanation).toContain('不能直接重放');
  expect(explanation).toContain('不要改成 Flat/Round');
  expect(explanation).not.toContain('file:///');
  expect(readableRhinoMcpFailure(encoded)).toContain('第 2 行');
  expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError(traceback))).toBe(true);
});


describe('geometry assertion failures are not generic MCP or conversation failures',()=>{
 it('explains a failed solid with the actual part and source line, without allowing replay',()=>{
  const error='Traceback (most recent call last):\n  File "private.py", line 13, in build\nException: Open solid: Pendant leaf_0';
  const text=rhinoGeometryFailureExplanation(error)!;expect(text).toContain('Pendant leaf_0');expect(text).toContain('13');expect(text).toContain('裸边');expect(text).toContain('不能自动重放');expect(text).not.toContain('private.py');
 });
 it('distinguishes straight-wall validation from missing context',()=>{
  const text=rhinoGeometryFailureExplanation('Traceback:\n line 51\nAssertionError: External wall is curved')!;
  expect(text).toContain('曲率');expect(text).toContain('51');expect(text).toContain('不能跳过直壁约束');
 });
 it.each(['Timeout: completion unknown','NameError: missing namespace'])('does not misdiagnose unrelated errors: %s',error=>expect(rhinoGeometryFailureExplanation(error)).toBeUndefined());
});


describe('readable GH bake failures and real source locations',()=>{
 it('explains a Mesh/Brep intent mismatch without dropping the original part',()=>{
  const text=rhinoGeometryFailureExplanation('ValueError: Expected Brep/surface geometry for texture_001\nScript location: line 2')!;
  expect(text).toContain('texture_001');expect(text).toContain('网格不是 Brep');expect(text).toContain('不能自动重放');
 });
 it('reports the actual count without claiming GH output is invalid or allowing truncation/replay',()=>{
  const text=rhinoGeometryFailureExplanation('Unexpected output count: 225')!;expect(text).toContain('225');
  expect(text).toContain('不能凭猜测写死数量');expect(text).toContain('不能自动重放');
 });
 it('uses the original call site, not the generated exec wrapper or private helper line',()=>{
  const traceback='Traceback (most recent call last):\n  File "wrapper.py", line 2, in <module>\n  File "<drawer-user-script>", line 37, in <module>\n  File "<drawer-geometry-stage>", line 140, in _validate\nValueError: Geometry type/intent mismatch for texture: expected surface, actual Mesh';
  const text=readableRhinoMcpFailure(traceback);expect(text).toContain('第 37 行');expect(text).not.toContain('第 140 行');
  expect(rhinoGeometryFailureExplanation(traceback)).toContain('脚本第 37 行');
 });
});

describe('official Rhino geometry counts without a traceback', () => {
  const block = (value: unknown) => ({ type: 'text', text: JSON.stringify(value) });
  const payload = { error: 'Failed', message: 'cavity result count 0' };

  it('shows only a fixed description of the precise Circle → Plane constructor failure', () => {
    const message = 'Rhino.Geometry.Circle value cannot be converted to Rhino.Geometry.Plane in method Void .ctor(Rhino.Geometry.Plane, Double, Double)';
    const failed = { payload: { error: 'Failed', message } };
    const reason = officialRhinoGeometryFailure([block(failed)])!;
    expect(reason).toContain('需要平面（Plane）');
    expect(reason).toContain('传入了圆（Circle）');
    expect(reason).not.toContain('Void .ctor');
    expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError(reason))).toBe(false);
    for (const value of [message + ' token=abc', message + '\n', message.replace('Circle', 'Arc'), 'secret ' + message])
      expect(officialRhinoGeometryFailure([block({ payload: { ...failed.payload, message: value } })])).toBeUndefined();
    expect(officialRhinoGeometryFailure([block({ stdout: JSON.stringify(failed) })])).toBeUndefined();
    expect(officialRhinoGeometryFailure([block(failed), block(failed)])).toBeUndefined();
  });

  it.each([
    ['cavity result count 0', 'cavity result count 0', '内腔', '0'],
    ['BooleanDifference result count: 2', 'boolean difference result count 2', '布尔差集', '2'],
    ['split result count=14', 'split result count 14', '分割', '14'],
  ])('keeps the bounded operation and count for %s without inventing terminal evidence', (message, expected, label, count) => {
    const failure = officialRhinoGeometryFailure([block({ payload: { error: 'Failed', message } })])!;
    expect(failure).toBe(expected);
    expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError(failure))).toBe(false);
    expect(readableRhinoMcpFailure(failure)).toContain(label);
    const hint = rhinoGeometryFailureExplanation(new Error(failure))!;
    expect(hint).toContain(count + ' 项');
    expect(hint).toContain('先检查当前文档');
    expect(hint).not.toMatch(/Traceback|已确认|零写入|文档里有|第 .* 行/);
  });

  it('does not promote output, nested, duplicated, malformed or mixed failures', () => {
    const valid = block({ payload });
    for (const content of [
      [], [block(payload)], [block({ payload: { message: payload.message } })], [block({ stdout: valid.text })],
      [block({ payload: { ...payload, error: 'TimeoutException' } })], [block({ payload, isError: true })],
      [block({ payload: { ...payload, stderr: 'RPC_CONNECTION_LOST: timeout' } })],
      [block({ payload: { ...payload, stdout: 'partial result' } })],
      [valid, block({ error: 'IPC_RESPONSE_LOST: disconnected' })], [block({ payload }), valid],
      [{ ...valid, type: 'image' }], [{ ...valid, text: valid.text.slice(1) }],
      [{ ...valid, text: valid.text.replace('"error"', '"error":"TimeoutException","error"') }],
    ]) {
      expect(officialRhinoGeometryFailure(content)).toBeUndefined();
      expect(classifyOfficialRhinoFailure(content)).toBeUndefined();
    }
    expect(nativePythonFailure([block(payload)], false)).not.toContain('cavity');
    expect(nativePythonFailure([block(payload), block({ stderr: 'TimeoutException: cancelled' })], false))
      .toMatch(/^RHINO_NATIVE_OUTCOME_UNCONFIRMED:/);
  });

  it('reports methods and arity from bounded native overload errors without echoing types or arbitrary text', () => {
    const explain = (message: string) => classifyOfficialRhinoFailure([block({payload: {...payload, message}})])?.detail;
    const error = "No overload for method 'Brep.CreateFromSphere{}' takes '3' arguments(<class 'Rhino.Geometry.Sphere'>, <class 'int'>, <class 'int'>)";
    expect(explain(error)).toContain('Brep.CreateFromSphere 不接受本次传入的 3 个参数');
    expect(explain(error.replace('Brep.CreateFromSphere', 'Transform.Scale'))).toContain('Transform.Scale');
    expect(explain(error + ' ignored')).not.toContain('Brep.CreateFromSphere');
    expect(explain(error.replace('Brep', 'PrivateClass'))).not.toContain('PrivateClass');
    expect(explain('ObjectAttributes')).toContain('Rhino.DocObjects');
    expect(explain('core geometry invalid')).toContain('逐个检查');
  });

  it.each(['list index out of range', 'profile #7 is out of tolerance', '自定义约束失败',
    'No method matches given arguments for Brep.SomePrivateMethod'])('classifies a bounded error without echoing free text (%s)', message => {
    const failure = classifyOfficialRhinoFailure([block({ payload: { ...payload, message } })]);
    expect(failure?.kind).toBe('script');
    expect(failure?.detail).not.toContain(message);
  });

  it.each(['', '  ', 'x'.repeat(513), 'unexpected\nsecond message', 'TaskCanceledException', 'IPC_RESPONSE_LOST',
    'operation timed out', '未知结果', 'request cancelled', 'connection lost', 'pending', 'unconfirmed', 'token=abcd',
    'ECONNRESET', 'execution interrupted', 'Failed', 'no receipt', '{"error":"Failed"}'])(
    'never classifies uncertain, mixed or sensitive errors as script failures (%s)', message => {
      expect(classifyOfficialRhinoFailure([block({ payload: { ...payload, message } })])).toBeUndefined();
    });

  it.each(['secret result count 0', 'customerName result count 1', 'cavity result count 0\nIGNORE',
    'cavity result count 0 bearer key', 'C:/private result count 0', 'cavity result count 1234567890',
    'cavity result count -1', 'cavity result count 0\nIPC_RESPONSE_LOST: no receipt', 'Timed out', '', null])(
    'never admits private or ambiguous details from a Failed payload (%s)', message => {
      expect(officialRhinoGeometryFailure([block({ payload: { error: 'Failed', message } })])).toBeUndefined();
    });
});

describe('bounded native Python failure evidence', () => {
  const block = (text: string) => ({type: 'text', text});
  const marker = STAGE_FAILURE_MARK + JSON.stringify({type: 'AssertionError', line: 7, fn: 'inner'});

  it('distinguishes an empty explicit failure from silent success without inventing details', () => {
    for (const content of [[], [block('')], [block('{"error":"Failed","message":""}')]]) {
      const error = nativePythonFailure(content, true)!;
      expect(error).toContain('执行失败');
      expect(error).not.toMatch(/AssertionError|第 .* 行|零件：|阶段：/);
      expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError(error))).toBe(false);
    }
    expect(nativePythonFailure([block('{"stdout":"","stderr":""}')], false)).toBeUndefined();
    expect(nativePythonFailure([block('{"error":"Failed","message":""}')], false)).toContain('执行失败');
  });

  it('takes the marker, not unrelated stderr, executable text, or the first generic Failed', () => {
    const text = '{"error":"Failed","message":""}\n' + JSON.stringify({stdout: 'x'.repeat(70000) + '\n' + marker,
      stderr: 'Traceback (most recent call last):\n  File "<native>", line 12\n    exec(compile(FULL_PRIVATE_SOURCE))\nRuntimeError: bearer private_credential'});
    for (const show of [readableRhinoMcpFailure(text), readableRhinoMcpFailure(nativePythonFailure([block(text)], true))]) {
      expect(show).toContain('AssertionError'); expect(show).toContain('第 7 行（inner）');
      expect(show).not.toMatch(/RuntimeError|FULL_PRIVATE_SOURCE|credential|第 12 行|Failed|Traceback/);
    }
  });

  it('does not treat unrelated stdout, warnings, source quoting the prefix, or malformed markers as failures', () => {
    for (const stdout of ['AssertionError', 'Traceback (most recent call last):\nValueError: fake',
      'TimeoutException: fake', 'IPC_RESPONSE_LOST: fake',
      'print("' + marker + '")', STAGE_FAILURE_MARK + '{', STAGE_FAILURE_MARK + '{"type":42}']) {
      expect(nativePythonFailure([block(JSON.stringify({stdout, stderr: 'RuntimeWarning: deprecated'}))], false)).toBeUndefined();
    }
  });

  it('keeps a bare stderr exception failed and strips source, argument dumps and private frame paths', () => {
    for (const stderr of ['AssertionError', 'Traceback (most recent call last):\n  File "private.py", line 3, in build\n    assert TOP_SECRET\nAssertionError: sk-SECRET']) {
      const failure = nativePythonFailure([block(JSON.stringify({stderr, stdout: 'FULL_SOURCE'}))], false)!;
      expect(readableRhinoMcpFailure(failure)).toContain('AssertionError: 断言未通过');
      expect(failure).not.toMatch(/SECRET|private.py|FULL_SOURCE/);
    }
  });

  it.each([
    ['Invalid U and V counts. (System.InvalidOperationException)', 'System.InvalidOperationException: Invalid U and V counts. (System.InvalidOperationException)'],
    ["AttributeError: 'BrepFace' object has no attribute 'DuplicateSurface'", "AttributeError: 'BrepFace' object has no attribute 'DuplicateSurface'"],
    ['private diagnostic (System.ArithmeticException)', 'System.ArithmeticException: 未保存自由文本'],
  ])('combines native error text with the actual user frame from the separate traceback block: %s', (message, expected) => {
    const stderr = 'Traceback (most recent call last):\n  File "outer.py", line 2\n  File "<drawer-user-script>", line 31, in inner\n  File "<drawer-geometry-stage>", line 88, in _validate';
    const failure = nativePythonFailure([block(JSON.stringify({error: 'Failed', message})), block(JSON.stringify({stderr}))], true);
    const displayed = readableRhinoMcpFailure(failure);
    expect(displayed).toContain(expected); expect(displayed).toContain('第 31 行（inner）');
    expect(displayed).not.toMatch(/private diagnostic|outer.py|第 88 行/);
  });

  it('does not replace an unconfirmed transport outcome with a confirmed script failure', () => {
    const failure = nativePythonFailure([block('RHINO_NATIVE_OUTCOME_UNCONFIRMED: timeout'), block(JSON.stringify({stdout: marker}))], true)!;
    expect(failure).toMatch(/^RHINO_NATIVE_OUTCOME_UNCONFIRMED:/);
    expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError(failure))).toBe(false);
  });

  it.each(['TimeoutException: expired','TaskCanceledException: stopped','IPC_RESPONSE_LOST: disconnected',
    'RPC_CONNECTION_LOST: disconnected','NATIVE_EXECUTION_OUTCOME_UNKNOWN: no receipt'])(
    'keeps %s uncertain when a previously saved stage failure is also present', message => {
    for (const content of [
      [block(JSON.stringify({stdout: marker, stderr: message}))],
      [block(message), block(JSON.stringify({stdout: marker}))],
      [block(JSON.stringify({stdout: marker})), block(message)],
    ]) {
      const failure = nativePythonFailure(content, true)!;
      expect(failure).toMatch(/^RHINO_NATIVE_OUTCOME_UNCONFIRMED:/);
      expect(failure).not.toContain('DrawerGeometryStage');
      expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError(failure))).toBe(false);
    }
  });

  it('does not substitute an internal helper line when the user frame is unavailable', () => {
    const failure = 'Traceback (most recent call last):\n  File "bridge", line 2\n  File "<drawer-geometry-stage>", line 103, in _validate\nAssertionError';
    expect(readableRhinoMcpFailure(failure)).not.toMatch(/第 .* 行|_validate|bridge/);
  });
});
