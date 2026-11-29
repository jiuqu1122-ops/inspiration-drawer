// Match a domain in prose without extracting it from an email, path, or
// explicitly written scheme. Chinese text can follow the domain directly.
const bareDomain = /(?<![\w@./\\+-])((?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63})(?![\w@-]|\.[\w-])(?::\d+)?(?:[/?#][a-z\d._~%!$&()*+,;=:@/?#[\]-]*)?/gi;
const sourceFileSuffix = /\.(?:css|html?|js|mjs|cjs|jsx|ts|tsx|json|xml|yaml|yml|toml|vue|svelte)$/i;

/** Apply only to text left after removing explicitly schemed URLs. The caller
 * must validate the inferred HTTPS address before using it. */
export function replaceBareWebAddresses(text: string, replace: (url: string) => string): string {
  return text.replace(bareDomain, (token, host: string) => (
    sourceFileSuffix.test(host) ? token : replace(`https://${token}`)
  ));
}
