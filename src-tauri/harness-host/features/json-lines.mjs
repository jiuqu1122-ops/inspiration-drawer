import { createInterface } from 'node:readline';
import { Transform } from 'node:stream';

// Node readline also splits at U+2028 and U+2029. Both are valid inside
// JSON strings. Decode UTF-8 across chunks before escaping them for readline.
export function readJsonLines(source) {
  const escaped = new Transform({
    decodeStrings: false,
    transform(text, _encoding, done) {
      done(null, text.replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029'));
    },
  });
  const lines = createInterface({ input: escaped, crlfDelay: Infinity });
  source.setEncoding('utf8').pipe(escaped);
  lines.once('close', () => source.unpipe(escaped));
  return lines;
}
