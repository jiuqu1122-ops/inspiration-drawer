/** Native-boundary test double for explicitly synthetic UI file/scene suites.
 * It does not exercise a filesystem, decoder, kernel or Rust. Physical TXT/CSV
 * suites instead re-open files and hash actual bytes. Never echo expectedRevision.
 */
export function syntheticVerificationFixture(command: string, args: Record<string, unknown> = {}) {
  if (command === 'desktop_runtime_verification_scope') return Promise.resolve({ accountId: 'a'.repeat(64), conversationId: args.conversationId });
  if (command === 'desktop_runtime_context_budget') return Promise.resolve({ accountId: 'a'.repeat(64), model: args.model,
    canonicalModelId: String(args.model), maxContextTokens: 128_000, effectiveOutputReserveTokens: 4_096,
    capacitySource: 'fallback-policy', capacityRevision: 'synthetic-policy-v1' });
  if (command !== 'desktop_runtime_verify_artifact') return undefined;
  return (async () => {
    const reference = String(args.reference);
    const bytes = new TextEncoder().encode(`synthetic-native-artifact-v1:${reference}`);
    const observedRevision = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
    return { reference, observedRevision, exists: true, readable: true, format: args.format ?? reference.split('.').pop(),
      parsed: true, decodable: true, playable: true, readbackVerified: true, readbackRevision: observedRevision, geometryValid: true };
  })();
}
