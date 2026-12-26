export type SceneTexture = 'matte' | 'gloss' | 'brushed' | 'satin' | 'wood' | 'fabric' |
  'leather' | 'glass' | 'stone' | 'ceramic' | 'rubber' | 'weave';

// The inspector's 210 × 90 crop at 2×. Smaller swatches crop the same grain.
export const textureWidth = 420;
export const textureHeight = 180;

const defaults: Record<SceneTexture, string> = {
  matte: '#8d9889', gloss: '#833934', brushed: '#afb2b5', satin: '#bdab8d',
  wood: '#b2845f', fabric: '#546878', leather: '#915336', glass: '#9bbdba',
  stone: '#dbd8d1', ceramic: '#e5d9c5', rubber: '#424647', weave: '#454950',
};

export function sceneTextureColor(texture: SceneTexture, hex?: string) {
  const color = hex?.trim();
  return color && /^#[a-f\d]{6}$/i.test(color) ? color : defaults[texture];
}

const fract = (v: number) => v - Math.floor(v);
const bell = (v: number) => Math.exp(-v * v);
const smooth = (v: number) => v * v * (3 - v * 2);
const wave = (v: number) => Math.sin(v * Math.PI * 2);
function hash(x: number, y: number) {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return (n ^ (n >>> 16)) / 2147483648;
}

function noise(x: number, y: number) {
  const i = Math.floor(x), j = Math.floor(y);
  const a = smooth(x - i), b = smooth(y - j);
  const top = hash(i, j) * (1 - a) + hash(i + 1, j) * a;
  const bottom = hash(i, j + 1) * (1 - a) + hash(i + 1, j + 1) * a;
  return top * (1 - b) + bottom * b;
}

// Pebbled hide. Two nearest cell distances give the creases. The direction
// between their centres gives the illuminated side of each raised grain.
function hide(x: number, y: number) {
  let near = 10, far = 10, normal = 0, other = 0;
  for (let j = Math.floor(y) - 1; j <= Math.floor(y) + 1; j++) {
    for (let i = Math.floor(x) - 1; i <= Math.floor(x) + 1; i++) {
      const dx = x - i - .5 + .46 * hash(i, j);
      const dy = y - j - .5 + .46 * hash(j + 34, i);
      const d = dx * dx + dy * dy;
      if (d < near) {
        far = near; other = normal;
        near = d; normal = .6 * dx + dy;
      } else if (d < far) {
        far = d; other = .6 * dx + dy;
      }
    }
  }
  const edge = Math.sqrt(far) - Math.sqrt(near);
  return .066 - .285 * bell(edge / .104) - .2 * (normal - other) * bell((edge - .15) / .155);
}

// Each field stores diffuse light and neutral reflections separately. The
// expensive grain is shared by every colour, at most 1.8 MiB for all twelve.
const fields = new Map<SceneTexture, Uint8ClampedArray>();

function lighting(texture: SceneTexture) {
  const saved = fields.get(texture);
  if (saved) return saved;
  const field = new Uint8ClampedArray(textureWidth * textureHeight * 2);
  let p = 0;
  for (let j = 0; j < textureHeight; j++) {
    for (let i = 0; i < textureWidth; i++) {
      const x = (i + .5) / 2, y = (j + .5) / 2;
      const u = i / textureWidth, v = j / textureHeight;
      const grain = hash(i, j);
      const daylight = 1.065 - .13 * u - .105 * v;
      const window = u + .19 * v;
      let body = daylight, shine = 0;
      switch (texture) {
        case 'matte': {
          const bloom = bell((window - .38) / .36);
          const powder = .65 * grain + .35 * noise(x / 1.3, y / 1.3);
          body += .095 * powder - .06;
          shine = .026 + .098 * bloom + .038 * powder;
          break;
        }
        case 'gloss': {
          const s = window - .16 * v * v + .18 * v;
          const edge = .5 - .5 * Math.tanh((s - .47) / .009);
          body -= .18 * bell((s - .58) / .19) + .09 * v;
          shine = .025 + .38 * edge * bell((s - .48) / .16) + .21 * bell((s - .494) / .004)
            + .12 * bell((s - .91) / .13) + .004 * grain;
          break;
        }
        case 'brushed': {
          const line = y + .095 * x;
          const scratch = .55 * noise(x / 30, line * 1.65) + .35 * noise(x / 6, line * 1.8) + .1 * grain;
          const s = u + .095 * v;
          body = .81 + .19 * wave(s * 1.45 - .19) - .15 * bell((s - .64) / .09) + .22 * scratch;
          shine = .035 + .64 * bell((s - .305) / .11) + .49 * bell((s - .825) / .15) + .09 * scratch;
          break;
        }
        case 'satin': {
          const s = window + .14 * v;
          const frost = .034 * grain + .018 * noise(x / .9, y / .9);
          body = daylight - .07 - .16 * bell((s - .77) / .21) + frost;
          shine = .038 + .27 * bell((s - .45) / .185) + .15 * bell((s - 1.12) / .2) + frost;
          break;
        }
        case 'wood': {
          const a = y + .105 * x + 3 * noise(x / 66, y / 34) + .55 * noise(x / 21, y / 9);
          const dx = (x - 126) * .285, dy = a - 53 + .11 * dx + .58 * noise(x / 11, a / 3.3);
          const radius = Math.sqrt(dx * dx + dy * dy);
          const b = a - dy * .79 * bell(radius / 18) + 1.8 * noise(x / 90, a / 12);
          const ring = b / 6.7 + .13 * noise(x / 19, b / 3.3) + .027 * grain;
          const latewood = bell((fract(ring) - .24) / .126);
          const fibre = noise(x / 27, b * 1.17) + .72 * noise(x / 6, b * 1.5);
          const knot = bell(radius / 4.9) * (.37 + .11 * wave(radius * .47 + .12 * noise(x / 4, a))
            + .24 * noise(x / 7, a / 1.4)) + .25 * bell(radius / 2);
          body += .06 - .18 * latewood + .14 * noise(x / 76, b / 6) + .095 * fibre
            - .22 * Math.max(0, fibre - .64) - knot + .044 * grain;
          shine = .06 * bell((window - .39) / .39);
          break;
        }
        case 'fabric': {
          // Rows of interlocking knit stitches, with a slight twist in each yarn.
          const a = (x + .14 * y) / 6.7 + .064 * noise(x / 10, y / 8);
          const b = (y - .14 * x) / 6.25 + .055 * noise(x / 7, y / 7);
          const row = fract(b), side = fract(a) - .5;
          const d = (Math.abs(side) - .41 + .29 * row) / .225;
          const crest = Math.sqrt(Math.max(0, 1 - d * d));
          const twist = wave(b * 3 + .54 * d + .08 * grain);
          const ridge = crest * (.78 + .22 * wave(row * .66 - .05));
          body *= .47 + ridge * .74 + .07 * twist + .14 * grain;
          shine = .04 + ridge * (.1 - .12 * d * Math.sign(side) + .027 * twist) + .03 * grain;
          break;
        }
        case 'leather': {
          const a = (x + .21 * y) / 5.25 + .146 * noise(x / 2.2, y / 2.2);
          const b = (y - .21 * x) / 3.78 + .132 * noise(x / 1.6, y / 2.5);
          const relief = hide(a, b);
          body *= .98 + .78 * relief + .083 * grain + .075 * noise(x / 19, y / 19);
          shine = (.036 + .113 * bell((window - .36) / .27)) * Math.max(0, 1 + relief * 3.4) + grain * .033;
          break;
        }
        case 'glass': {
          const s = u + .36 * v;
          const caustic = v - .33 + .26 * wave(.47 * u + .23);
          body = .72 + .2 * Math.tanh((s - .63) / .14) + .06 * wave(1.8 * s);
          shine = .12 + .33 * bell((s - .47) / .19) + .32 * bell((s - .58) / .013)
            + .19 * bell((s - .606) / .005) + .23 * bell((s - 1) / .072)
            + .18 * bell(caustic / .085) + .017 * grain;
          break;
        }
        case 'stone': {
          const cloud = noise(x / 33, y / 29);
          const cracks = 15 * cloud + 5.5 * noise(x / 12, y / 12) + 2.4 * noise(x / 5, y / 4)
            + .9 * noise(x / 1.6, y / 1.5) + .32 * grain;
          const vein = y + .58 * x - 94 + cracks;
          const branch = y + .16 * x - 75 + cracks * .72;
          body += .059 * cloud + .051 * noise(x / 7, y / 7) + .036 * grain
            - .14 * bell(vein / 4) - .31 * bell(vein / .85) - .23 * bell(branch / .74)
            - .12 * bell((vein - 26) / 1.5) + .14 * bell((vein + 2) / 1.2);
          shine = .055 * bell((window - .35) / .4) + .61 * Math.max(0, .87 - body);
          break;
        }
        case 'ceramic': {
          const a = x / 5, b = y / 5;
          const col = Math.floor(a), row = Math.floor(b);
          const dx = fract(a) - .5 + .38 * hash(col, row), dy = fract(b) - .5 + .38 * hash(row - 11, col);
          const size = Math.max(0, hash(col, row + 47) - .5) * .205;
          const fleck = Math.exp(-(dx * dx + dy * dy) / (.0001 + size * size));
          body += .022 * noise(x / 6, y / 7) - .45 * fleck + .026 * grain - .085 * v;
          shine = .045 + .32 * bell((window - .39) / .095) + .02 * grain;
          break;
        }
        case 'rubber': {
          const a = x + .21 * y, b = y - .21 * x;
          const dy = fract(b / 4) - .5;
          const dx = fract(a / 4.65 + .5 * Math.floor(b / 4)) - .5;
          const d = Math.sqrt(dx * dx + dy * dy);
          body += .115 * grain - .52 * bell(d / .19);
          shine = .047 + .035 * grain + .04 * bell((window - .26) / .36)
            + .36 * (dx + dy) * bell((d - .225) / .096);
          break;
        }
        case 'weave': {
          const a = (x + .32 * y) / 4.85, b = (y - .32 * x) / 4.85;
          const along = ((Math.floor(a) - Math.floor(b)) & 3) < 2;
          const t = along ? b : a;
          const d = fract(t) * 2 - 1;
          const arch = Math.sqrt(1 - d * d);
          const strands = .075 * wave(4 * t) + .073 * grain;
          body *= .45 + arch * (along ? .46 : .65) + strands;
          shine = .018 + arch * (along ? .05 : .15) + .25 * arch * bell((window - (along ? .84 : .39)) / .22)
            + strands * .38;
          break;
        }
      }
      field[p++] = 160 * body;
      field[p++] = 255 * shine;
    }
  }
  fields.set(texture, field);
  return field;
}

export function paintSceneTexture(data: Uint8ClampedArray, texture: SceneTexture, color: string) {
  const field = lighting(texture);
  const rgb = Number.parseInt(color.slice(1), 16);
  const red = rgb >> 16, green = (rgb >> 8) & 255, blue = rgb & 255;
  // Pale mineral veins catch more light against dark stone.
  const reflection = texture === 'stone' ? 1 + Math.max(0, 1 - (red + green + blue) / 510) * 1.8 : 1;
  for (let i = 0, j = 0; i < field.length; i += 2) {
    const highlight = Math.min(255, field[i + 1] * reflection);
    const shade = field[i] / 160 * (1 - highlight / 255);
    data[j++] = red * shade + highlight;
    data[j++] = green * shade + highlight;
    data[j++] = blue * shade + highlight;
    data[j++] = 255;
  }
}
