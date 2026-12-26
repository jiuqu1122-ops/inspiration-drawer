import { paintSceneTexture, textureHeight, textureWidth, type SceneTexture } from './cmfSceneTexture';

// Orthographic camera. Each texel stores diffuse gain, specular light and
// coverage, so changing the simulated colour never needs another lighting pass.
export const sphereSize = 320;
const fields = new Map<SceneTexture, Uint8ClampedArray>();
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const gauss = (x: number) => Math.exp(-x * x);
const smooth = (x: number) => { const a = clamp(x); return a * a * (3 - 2 * a); };
const band = (coord: number, center: number, radius: number, soft: number) =>
  smooth(.5 + (radius - Math.abs(coord - center)) / soft);

function shadeSphere(texture: SceneTexture) {
  const saved = fields.get(texture);
  if (saved) return saved;
  const size = sphereSize;
  const result = new Uint8ClampedArray(size * size * 3);
  const detail = new Uint8ClampedArray(textureWidth * textureHeight * 4);
  paintSceneTexture(detail, texture, '#808080');
  const brushed = texture === 'brushed';
  const gloss = texture === 'gloss';
  const glass = texture === 'glass';
  const satin = texture === 'satin';
  const textile = texture === 'fabric' || texture === 'weave';
  const polished = glass || gloss || texture === 'ceramic' || texture === 'stone';
  const roughness = polished ? (glass || gloss ? .044 : .15) : brushed ? .28 : .65;
  const radius = size * .4375;
  let pos = 0;
  for (let row = 0; row < size; row++) {
    const y = (size * .47 - row - .5) / radius;
    for (let col = 0; col < size; col++) {
      const x = (col + .5 - size / 2) / radius;
      const r2 = x*x + y*y;
      const coverage = clamp((1 - r2) * radius * .5 + .5);
      const ground = y < -.73
        ? .54 * gauss((x - .02) / .38) * gauss((y + .974) / .067)
          + .19 * gauss((x - .12) / .59) * gauss((y + .971) / .115)
        : 0;
      if (!coverage) {
        pos += 2;
        result[pos++] = 255 * ground;
        continue;
      }
      const z = Math.sqrt(Math.max(0, 1 - r2));
      // Keep woven rows on latitude lines. Use a pole-free projection
      // for cut surfaces to avoid a visible seam in the stone and timber.
      const ny = .99955 * y + .03 * z, nz = .99955 * z - .03 * y;
      const longitude = Math.atan2(x, nz), latitude = Math.asin(clamp((ny + 1) * .5) * 2 - 1);
      const cut = texture === 'wood' || texture === 'stone' || texture === 'brushed';
      const bend = cut ? Math.acos(z) / Math.sqrt(Math.max(.0001,r2)) : 0;
      const tx = clamp(.5 + (cut ? x*bend*.25 : longitude * (textile ? .17 : .237))) * (textureWidth - 1);
      const ty = clamp(.5 - (cut ? y*bend*.30 + .04*z : latitude / Math.PI)) * (textureHeight - 1);
      const ix = Math.floor(tx), iy = Math.floor(ty);
      const offset = 4 * (iy * textureWidth + ix);
      const next = iy < textureHeight - 1 ? offset + textureWidth * 4 : offset;
      const stride = ix < textureWidth - 1 ? 4 : 0;
      const u = tx - ix, v = ty - iy;
      const line0 = detail[offset] * (1-u) + detail[offset + stride] * u;
      const line1 = detail[next] * (1-u) + detail[next + stride] * u;
      const grain = (line0 * (1-v) + line1 * v) / 128;
      const key = -.47*x + .65*y + .597*z;
      const diffuse = .5 * (key + .18 + Math.sqrt((key + .18)**2 + .076));
      const light = .35 + .565 * Math.sqrt(diffuse) + .094*y
        + .094 * Math.max(0,-y) + .07 * Math.max(0, x - .2);
      const fresnel = (1-z) ** 3;
      const reflectedX = 2*z*x, reflectedY = 2*z*y, reflectedZ = 2*z*z - 1;
      const tall = band(reflectedX + .14*reflectedY, -.58, .24, roughness)
        * band(reflectedY, .51, .235, roughness) * smooth((reflectedZ+.08)/.25);
      const side = band(reflectedZ, -.38, .085, roughness)
        * band(reflectedY, .22, .56, roughness+.17) * smooth(x*5);
      const softbox = gauss((reflectedX+.46)/.52) * gauss((reflectedY-.65)/.43) * smooth((reflectedZ+.3)*1.8);
      const rim = gauss((z-.25)/.16) * clamp(.24 + .6*x + .47*y);
      const bounce = gauss((y+.78)/.19) * (.58+.42*z);
      const contact = .32 * smooth((-y-.84)/.16);
      let pigment = grain * (light - contact);
      let shine = .05*softbox + .095*rim + .05*fresnel + .04*bounce;
      if (glass) {
        const horizon = -.22 + .47*x*x;
        const edge = gauss((z-.25)/.18);
        const focus = gauss((y+.66)/.22)*gauss((x-.31)/.44);
        pigment = .89 - .27*smooth((y-horizon)/.26) - .38*edge + .14*x - .06*y;
        shine = .11 + .18*gauss((y+.32)/.35) + .38*focus + .12*gauss((y-horizon)/.035)
          + .97*tall + .7*side + .32*softbox + .71*fresnel + .24*rim
          + .38*gauss((z-.43)/.045)*clamp(-y+x*.5);
      } else if (brushed) {
        const h = reflectedY - .08*x;
        const lobe = .54 * gauss((h-.53)/.28) + .35 * gauss((h+.60)/.18);
        const scratch = (grain - .95) * .32;
        pigment = (.47 + .45*smooth((h+.13)/.68) - .17 * gauss((h+.14)/.21)
          + .18 * reflectedZ + scratch + .22 * bounce) * (1 - contact);
        shine = lobe * (.84 + .17*z) + .62*side + .32*tall
          + .14 * fresnel + .22*rim + .03*grain + .12*scratch;
      } else if (satin) {
        pigment = (.84+.16*grain)*(light - contact) - .115*gauss((reflectedY+.17)/.32);
        shine = .35*softbox + .18*side + .18*rim + .1*bounce + .08*fresnel + .02*grain;
      } else if (polished) {
        const reflectance = gloss ? .87 : texture === 'ceramic' ? .57 : .28;
        if (gloss) pigment = light - contact;
        shine += reflectance * (tall + .63*side + .28*softbox + .095*bounce + .22*fresnel);
      } else if (textile) {
        pigment *= .93;
        shine += grain * (.105*fresnel + .026*softbox + .03*rim);
      } else {
        const strength = texture === 'leather' ? .105 : texture === 'wood' ? .09 : .065;
        shine += strength * (tall + .27*side) * grain;
      }
      const alpha = coverage + (1-coverage)*ground;
      const mix = coverage / alpha;
      result[pos++] = 150 * pigment * (1-clamp(shine)) * mix;
      result[pos++] = 255 * shine * mix;
      result[pos++] = 255 * alpha;
    }
  }
  fields.set(texture, result);
  return result;
}

export function paintSceneSphere(pixels: Uint8ClampedArray, texture: SceneTexture, color: string) {
  const field = shadeSphere(texture);
  const rgb = Number.parseInt(color.slice(1),16);
  const red = (rgb >> 16) / 150, green = ((rgb >> 8) & 255) / 150, blue = (rgb & 255) / 150;
  for (let i = 0, p = 0; i < field.length; i += 3) {
    pixels[p++] = field[i] * red + field[i+1];
    pixels[p++] = field[i] * green + field[i+1];
    pixels[p++] = field[i] * blue + field[i+1];
    pixels[p++] = field[i+2];
  }
}
