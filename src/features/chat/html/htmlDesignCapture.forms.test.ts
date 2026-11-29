import { describe, expect, it } from 'vitest';
import { HTML_DESIGN_CAPTURE_SCRIPT } from './htmlDesignCapture';
import { parsePrototype } from '../prototypes/prototypeSchema';

// Exercise the exact string shipped into srcdoc (not a reimplementation of the conversion).
// Only layout measurements and the DOM/parent message boundary are synthetic.
class ElementStub {
  nodeType = 1;
  name = '';
  children: ElementStub[] = [];
  labels: { innerText: string }[] = [];
  masked = false;
  constructor(readonly tagName: string, readonly id: string, readonly attrs: Record<string, string> = {}) {}
  get childNodes() { return this.children; }
  getAttribute(key: string) { return this.attrs[key] ?? null; }
  closest() { return this.attrs['data-sensitive'] === 'true' ? this : null; }
  getBoundingClientRect() { return { left: 4, top: 4, width: 150, height: 20 }; }
}
class Input extends ElementStub {
  value = 'on'; placeholder = ''; checked = false; indeterminate = false;
  constructor(id: string, readonly type: string, attrs?: Record<string, string>) { super('INPUT', id, attrs); }
}
class Select extends ElementStub {
  constructor(id: string, readonly selectedOptions: { label: string; value: string }[], readonly multiple = false, attrs?: Record<string, string>) { super('SELECT', id, attrs); }
  get value(): string { throw new Error('must not read the select submission value'); }
}
class Textarea extends ElementStub { value = ''; placeholder = ''; constructor(id: string) { super('TEXTAREA', id); } }
const unusedMedia = class {};
const style = { opacity: '1', display: 'block', visibility: 'visible', transform: 'none', filter: 'none', backdropFilter: 'none',
  backgroundImage: 'none', backgroundColor: 'transparent', borderTopColor: 'transparent', boxShadow: 'none', color: '#252525', accentColor: 'auto', fontSize: '14px',
  fontWeight: '400', fontFamily: 'Arial', lineHeight: '20px', overflowX: 'hidden', overflowY: 'hidden', content: 'none' };
async function capture(controls: ElementStub[]) {
  const body = new ElementStub('BODY', ''); body.children = controls;
  let receive!: (event: object) => Promise<void>;
  let response!: { error?: string; prototype: unknown; warnings: string[] };
  const parent = { postMessage: (message: typeof response) => { response = message; } };
  Object.assign(body, { scrollWidth: 400, scrollHeight: 220 });
  const dom = {
    window: { addEventListener: (_type: string, handler: typeof receive) => { receive = handler; } }, parent,
    document: { title: '合成表单', body, documentElement: { clientWidth: 400, clientHeight: 220 } }, scrollX: 0, scrollY: 0,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, HTMLInputElement: Input, HTMLSelectElement: Select, HTMLTextAreaElement: Textarea,
    HTMLImageElement: unusedMedia, HTMLCanvasElement: unusedMedia, SVGSVGElement: unusedMedia,
    getComputedStyle: (el: ElementStub) => ({ ...style, getPropertyValue: () => el.masked ? 'disc' : 'none' }),
  };
  new Function(...Object.keys(dom), HTML_DESIGN_CAPTURE_SCRIPT)(...Object.values(dom));
  await receive({ source: parent, data: { channel: 'drawer-static-design-v1', kind: 'request', id: 'form-test' } });
  expect(response.error).toBeUndefined();
  const { nodes } = parsePrototype(response.prototype);
  return { nodes, response, children: (name: string) => nodes.filter(n => n.parentId === nodes.find(p => p.name === name)?.id) };
}
const option = (label: string) => ({ label, value: 'PRIVATE-SUBMISSION-VALUE' });

describe('editable visual state of native HTML form controls', () => {
  it('uses display labels in option order, including a labeled empty value, multi-select and no selection', async () => {
    const { children, response } = await capture([
      new Select('category', [option('金属')]), new Select('multi', ['木材', '金属'].map(option), true),
      new Select('empty', []), new Select('empty-list', [], true), new Select('blank-label', [option('')]),
      new Select('prompt', [{ label: '请选择材质', value: '' }]),
    ]);
    for (const [id, text] of [['category', '金属'], ['multi', '木材、金属'], ['empty', '未选择'], ['empty-list', '未选择'], ['prompt', '请选择材质']])
      expect(children(id)).toMatchObject([{ kind: 'text', text }]);
    expect(children('blank-label')).toEqual([]);
    expect(JSON.stringify(response)).not.toContain('PRIVATE-SUBMISSION-VALUE');
  });

  it('writes an editable outline plus only the active check, mixed bar or radio dot, without reading .value', async () => {
    const choices = [new Input('al', 'checkbox'), new Input('steel', 'checkbox'), new Input('mixed', 'checkbox'),
      new Input('r-on', 'radio'), new Input('r-off', 'radio')];
    choices[0].checked = choices[2].checked = choices[3].checked = true;
    choices[2].indeterminate = true; // takes precedence over checked
    for (const c of choices) Object.defineProperty(c, 'value', { get() { throw new Error('not a visual state'); } });
    const { children } = await capture(choices);
    expect(children('al')).toMatchObject([{ kind: 'rect' }, { kind: 'vector', name: '勾选标记' }]);
    expect(children('steel')).toMatchObject([{ kind: 'rect', name: '复选框 · 未选' }]);
    expect(children('mixed')).toMatchObject([{ kind: 'rect' }, { kind: 'rect', name: '半选横线' }]);
    expect(children('r-on')).toMatchObject([{ kind: 'rect', radius: 10 }, { kind: 'rect', name: '选中圆点' }]);
    expect(children('r-off')).toMatchObject([{ kind: 'rect', name: '单选框 · 未选', radius: 10 }]);
  });

  it('never reads private values or selected labels, exports constant masks and ignores hidden inputs', async () => {
    const secret = 'SYNTHETIC-DO-NOT-EXPORT';
    const fields = [new Input('pwd', 'password', { 'aria-label': secret }), new Input('file', 'file'),
      new Input('otp', 'text', { autocomplete: 'section-login one-time-code' }), new Input('payment', 'text', { autocomplete: 'cc-number' }),
      new Textarea('apiKey'), new Input('masked', 'text'), new Textarea('private-notes'), new Input('mail', 'email'), new Input('field-1', 'text')];
    fields[5].masked = true; fields[6].attrs['data-sensitive'] = 'true'; fields[8].labels = [{ innerText: 'API key' }];
    const hidden = new Input(secret, 'hidden');
    for (const el of [...fields, hidden]) { el.placeholder = secret; Object.defineProperty(el, 'value', { get() { throw new Error('private value read'); } }); }
    const select = new Select('private-select', [option(secret)], false, { autocomplete: 'cc-exp-month' });
    Object.defineProperty(select, 'selectedOptions', { get() { throw new Error('private labels read'); } });
    const { nodes, response } = await capture([...fields, hidden, select]);
    expect(nodes.filter(n => n.kind === 'text').map(n => n.text)).toEqual(Array(fields.length + 1).fill('••••'));
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  it('retains ordinary visible text and placeholders as editable text', async () => {
    const query = Object.assign(new Input('query', 'search'), { value: '拉丝' });
    const note = Object.assign(new Textarea('notes'), { placeholder: '填写设计备注' });
    const { children } = await capture([query, note]);
    expect(children('query')).toMatchObject([{ kind: 'text', text: '拉丝' }]);
    expect(children('notes')).toMatchObject([{ kind: 'text', text: '填写设计备注' }]);
  });
});
