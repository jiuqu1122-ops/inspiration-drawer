import { requestsInteractivePrototype, resolvePrototypeDelivery } from './prototypeDeliveryPolicy';
import { assertReachablePrototypeFlow } from './prototypeFlowQuality';
import { assertInteractivePrototypeHtml } from './prototypeHtmlQuality';
import { parsePrototype } from './prototypeSchema';

/** Write-time only. Do not apply to generic HTML reports, static Sketch
 * exports, streaming drafts, or previously saved artifacts when opening them. */
export function assertPrototypeToolQuality(userText: string, toolName: string, args: Record<string, unknown>): void {
  const delivery = resolvePrototypeDelivery(userText);
  if (delivery?.format === 'html' && toolName === 'create_file' && args.format === 'html') {
    assertInteractivePrototypeHtml(args.content);
  } else if (delivery?.format === 'sketch' && toolName === 'create_ui_prototype' && requestsInteractivePrototype(userText)) {
    assertReachablePrototypeFlow(parsePrototype(args.prototype));
  }
}
