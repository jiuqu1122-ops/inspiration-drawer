import type { CmfSample } from './cmfLibraryModel';
import type { CmfMaterial } from './cmfProject';
import type { SceneTexture } from './cmfSceneTexture';

export interface SceneSample extends CmfSample {
  scene: string;
  part: string;
  note: string;
  texture: SceneTexture;
  reference: string;
  confidence: 'high' | 'medium' | 'low';
  sources: number[];
}

type SceneGroup = { id: string; name: string; description: string };
type Evidence = Pick<SceneSample, 'reference' | 'confidence' | 'sources'>;

// Only high-confidence material and process entries are used here. Source numbers
// point to the cited passage in cmf-kb, not to measured colour values.
function basis(reference: string, ...sources: number[]): Evidence {
  return { reference, confidence: 'high', sources };
}

// Parts, pairing suggestions and simulated colours are editable design examples.
// Keep each key independent of its display name and order in the catalogue.
type Example = [
  key: string, part: string, category: string, material: string, finish: string, texture: SceneTexture,
  color: string, hex: `#${string}`, evidence: Evidence, note: string,
];

const catalog: (SceneGroup & { samples: Example[] })[] = [
  {
    id: 'electronics', name: '消费电子', description: '电脑、桌面外设和穿戴设备的外壳、握持面与织网',
    samples: [
      ['lid', '笔记本上盖', '金属', '铝合金', '细喷砂 + 阳极氧化染色', 'satin',
        '烟蓝', '#71889B', basis('fin-anodizing', 82, 50), '上盖与转轴并排打样，翻转屏幕对比蓝色深浅。'],
      ['keycap', '键盘键帽', '塑料', 'ABS', '模具咬花 · 细梨地纹', 'matte',
        '燕麦白', '#E6DFCF', basis('fin-texture-mechanical', 50), '把常用键和空格键装在一起，侧看纹理是否一致。'],
      ['mouse', '鼠标侧握区', '橡胶', 'TPE + ABS', '双色注塑包胶', 'rubber',
        '岩灰', '#575F62', basis('mat-rubber-elastomer', 54, 66), '让拇指跨过软硬胶接缝，检查是否有明显台阶。'],
      ['strap', '智能手表表带', '橡胶', 'TPU', '半透明着色注塑', 'rubber',
        '青提绿', '#A6C49B', basis('mat-rubber-elastomer', 54), '弯折表带，对比扣孔和厚边的透色差异。'],
      ['speaker', '桌面音箱面网', '织物', '棉纱', '双色经纬机织', 'fabric',
        '麦芽棕', '#B7A08B', basis('proc-braiding', 35), '把织物覆在深色网架上，看背板是否透出条纹。'],
      ['controller', '游戏手柄握把', '涂层', 'PC + ABS', '喷涂软触橡胶漆', 'matte',
        '墨紫', '#524A61', basis('fin-painting', 78, 57), '与硬质按键做触感对比，握持后检查手印。'],
    ],
  },
  {
    id: 'phone', name: '手机', description: '中框、背盖、镜头与按键的光泽和细节搭配',
    samples: [
      ['frame', '手机中框', '金属', '铝合金', '拉丝 + 阳极氧化封孔', 'brushed',
        '深空灰', '#52575F', basis('fin-anodizing', 82, 50), '顺着长边拉丝，转角处检查纹路衔接。'],
      ['back', '玻璃后盖', '玻璃', '曲面玻璃', 'UV 转印细纹 + NCVM 真空镀', 'glass',
        '潮汐蓝', '#7398BD', basis('fin-pvd-ncvm', 8), '转动后盖观察明暗带，避开标识区的强反光。'],
      ['ceramic', '陶瓷背板', '陶瓷', '氧化锆陶瓷', '精磨 + 镜面抛光', 'ceramic',
        '玉白', '#F2F0E6', basis('mat-ceramic', 54, 50), '搭配窄银边，在侧光下看曲面高光是否连续。'],
      ['lens', '镜头盖片', '玻璃', '光学玻璃', '蒸镀 AF 抗指纹涂层', 'glass',
        '夜幕黑', '#20262E', basis('fin-uv-and-special', 50), '叠在黑色底板上模拟装机，按压擦拭后再看反光。'],
      ['button', '侧边按键', '金属', '不锈钢', 'PVD 真空镀金色膜', 'gloss',
        '浅砂金', '#D9BE91', basis('fin-pvd-ncvm', 50), '用中框实样遮住按键侧面，确认露出的金色面积。'],
      ['leather', '后盖贴面', '皮革', '真皮', '保留皮纹贴合', 'leather',
        '枣红棕', '#844B40', basis('color-trends', 38, 40), '用实际镜头开孔试贴，检查弧边和孔边的收口。'],
    ],
  },
  {
    id: 'audio', name: '耳机', description: '入耳式与头戴式耳机的贴肤件、装饰件和充电盒',
    samples: [
      ['tip', '入耳式耳塞套', '硅胶', 'LSR 液态硅胶', '半透注塑成型', 'rubber',
        '薄雾白', '#E8EBE8', basis('mat-rubber-elastomer', 54), '装上深色导音管，检查薄边与厚芯的透色差。'],
      ['shell', '耳机腔体外壳', '塑料', 'PC', 'NCVM 非导电真空镀', 'gloss',
        '钨灰', '#676875', basis('fin-pvd-ncvm', 8, 78), '左右耳配对打样，旋转对比曲面的反光范围。'],
      ['slider', '头梁伸缩片', '金属', '不锈钢', '纵向细拉丝', 'brushed',
        '冷银', '#B8C2C9', basis('fin-texture-mechanical', 87, 57), '将拉丝方向与伸缩方向对齐，拉开后检查擦痕。'],
      ['cushion', '耳罩外圈', '织物', '棉纱', '经纬机织包覆', 'fabric',
        '暮蓝', '#45566F', basis('proc-braiding', 35), '用弧形衬垫包样，检查内圈皱褶和接缝位置。'],
      ['mesh', '开放式耳机格栅', '金属', '不锈钢薄板', '光化学蚀刻镂空', 'matte',
        '铅灰', '#787F84', basis('fin-texture-mechanical', 87), '背衬黑网后观察孔纹，避开明显的干涉条纹。'],
      ['case', '充电盒上盖', '塑料', '珠光 ABS', '免喷涂注塑', 'satin',
        '柔杏粉', '#E7C8BD', basis('mat-coating-film', 93), '从铰链侧打光，检查珠光流向和熔接痕。'],
    ],
  },
  {
    id: 'appliance', name: '家电', description: '厨房电器、洗护设备与空气处理设备的面板和控制件',
    samples: [
      ['door', '冰箱门板', '金属', 'VCM 钢板', '木纹装饰膜覆贴', 'wood',
        '浅榛木', '#B8A088', basis('case-home-appliance', 31), '双门合拢看纹路走向，抽屉面板也一起排版。'],
      ['panel', '烤箱操作面板', '玻璃', '钢化玻璃', '背面丝网印刷', 'glass',
        '曜石黑', '#27282C', basis('mat-glass', 50), '分别检查熄屏和点亮状态下图标与底色的对比。'],
      ['dial', '洗衣机旋钮', '金属', '铝合金', '端面车削 CD 同心纹', 'brushed',
        '雾银', '#BDBFBC', basis('fin-texture-mechanical', 78), '装到控制面板上转动旋钮，观察光带是否偏心。'],
      ['cover', '新风机前盖', '织物', '毛毡', '毛毡贴面包覆', 'fabric',
        '暖灰褐', '#A79D91', basis('case-home-appliance', 7), '和墙面样板并排挂起，检查边角露底与纤维方向。'],
      ['display', '咖啡机触控区', '塑料', 'PC + PET 膜', 'IML 模内装饰印刷图标', 'gloss',
        '浓缩咖', '#493730', basis('fin-imd-iml', 50, 49, 10), '对齐背光窗口打样，检查图标边界和遮光区。'],
      ['handle', '吸尘器握柄', '塑料', 'PC + ABS', '模具咬花 · 细砂纹', 'matte',
        '鼠尾草绿', '#96A697', basis('fin-texture-mechanical', 50), '与开关按键采用不同粗细的纹理，闭眼试握。'],
    ],
  },
  {
    id: 'furniture', name: '家具', description: '坐具、桌架与软包的木作、编织和成型表面',
    samples: [
      ['seat', '餐椅座板', '木材', '多层胶合板', '曲面模压层板胶合', 'wood',
        '浅麦木', '#D6B98B', basis('proc-wood-lamination', 99, 88), '把座板前缘和侧剖面一起打样，看层线是否整齐。'],
      ['leg', '边桌腿架', '木材', '水曲柳实木', '榫卯拼接', 'wood',
        '蜜棕', '#A77549', basis('proc-mortise-tenon', 90), '先拼一个桌角，比较顺纹和端面吸色后的明暗。'],
      ['back', '休闲椅靠背', '编织', '天然藤条', '手工交错编织', 'weave',
        '藤黄', '#C6A463', basis('proc-braiding', 35), '在实际椅框内拉紧藤面，检查边缘孔距与疏密。'],
      ['arm', '扶手椅弧形扶手', '木材', '实木弯料', '蒸汽热弯定型', 'wood',
        '茶褐', '#8C6248', basis('proc-wood-steam-bending', 51, 88), '左右扶手成对放样，检查外弧木纹和端头回弹。'],
      ['sofa', '沙发坐垫套', '织物', '麻纱', '混色经纬机织', 'fabric',
        '亚麻灰', '#B4ACA1', basis('proc-braiding', 35), '坐垫与靠垫采用同一经向，在窗边看色差。'],
      ['stool', '一体矮凳', '塑料', 'PE 聚乙烯', '着色粉料滚塑成型', 'matte',
        '柿橙', '#CF7047', basis('proc-rotational-molding', 48), '选取带圆角的样件，看转折处颜色与分模线。'],
    ],
  },
  {
    id: 'automotive', name: '汽车内饰', description: '座椅、门板、中控与出风口的层次和触感',
    samples: [
      ['dash', '仪表台饰面', '塑料', 'ABS', '模具咬花 · 皮革纹', 'leather',
        '炭灰', '#3D4041', basis('fin-texture-mechanical', 50), '把样板倾斜到仪表台角度，检查前挡玻璃中的倒影。'],
      ['door', '车门饰条', '塑料', 'PC + ABS', 'IMR 模内转印木纹', 'wood',
        '烟熏棕', '#705444', basis('fin-imd-iml', 49, 50, 10), '前后门分别排纹，关门后检查腰线处纹路的衔接。'],
      ['seat', '座椅中片', '织物', '毛纱', '深浅双色机织', 'fabric',
        '松针绿', '#445A53', basis('proc-braiding', 35), '将面料拉到坐垫弧面，比较受拉前后的透底程度。'],
      ['trim', '中控装饰板', '复合材料', '碳纤维增强树脂', '斜纹编织 + 透明树脂覆面', 'weave',
        '墨黑', '#282D31', basis('mat-composite', 54), '用换挡区开孔样板查看斜纹在转角处是否扭曲。'],
      ['dial', '空调旋钮外圈', '金属', '铝合金', '喷砂 + 阳极氧化', 'satin',
        '暖钛灰', '#928A80', basis('fin-anodizing', 50, 82), '从驾驶位与副驾位分别看旋钮边缘的反光。'],
      ['vent', '出风口拨片', '塑料', 'ABS', '铜镍铬装饰电镀', 'gloss',
        '亮铬银', '#CFD5D7', basis('fin-electroplating', 50, 102), '只在指腹接触的窄面留亮边，试装后检查接缝。'],
    ],
  },
  {
    id: 'lighting', name: '灯具', description: '灯罩、灯体和五金件在开灯与熄灯时的观感',
    samples: [
      ['pendant', '吊灯灯罩', '玻璃', '有色玻璃', '人工吹制成型', 'glass',
        '琥珀黄', '#CE965B', basis('proc-glass-blowing', 77), '点亮后看罩口与弧顶的色差，成组悬挂再校对轮廓。'],
      ['base', '台灯底座', '陶瓷', '陶瓷坯体', '注浆成型 + 上釉烧成', 'ceramic',
        '青瓷绿', '#ABC2B1', basis('proc-ceramic-slip-casting', 64), '在底座转折处保留釉色变化，试配暖白灯罩。'],
      ['diffuser', '阅读灯扩散罩', '塑料', 'PMMA 亚克力', '乳白着色注塑', 'satin',
        '云朵白', '#F0EFE9', basis('mat-plastic', 54), '搭配实际光源，检查正面有无可见亮点。'],
      ['shade', '落地灯外罩', '编织', '竹条', '手工疏密编织', 'weave',
        '淡竹黄', '#D6B975', basis('proc-braiding', 35), '试编不同疏密的样片，靠墙点灯对比投影边界。'],
      ['arm', '壁灯支臂', '涂层', '钢管', '静电粉末涂装', 'matte',
        '陶土红', '#AC5941', basis('fin-painting', 103, 50), '支臂与壁座同批试喷，检查内弯和焊缝处的覆盖。'],
      ['ring', '灯罩装饰环', '金属', '黄铜', '机械抛光', 'gloss',
        '黄铜金', '#C49D58', basis('fin-texture-mechanical', 87), '抛光环靠近光源时试调亮边宽度，从下方检查眩光。'],
    ],
  },
  {
    id: 'beauty', name: '美妆包装', description: '香水、彩妆与护肤品的瓶器、盖件、泵头和内托',
    samples: [
      ['bottle', '香水瓶身', '玻璃', '透明玻璃', '局部蒙砂丝印', 'glass',
        '浅蔷薇', '#E5BDC1', basis('mat-glass', 50), '用有色液体模拟灌装，检查瓶肩文字的清晰度。'],
      ['lotion', '化妆水瓶', '塑料', 'PET', '拉伸吹塑成型', 'glass',
        '冰川蓝', '#B0D6DC', basis('proc-blow-molding', 57), '对比瓶底与瓶身的着色深浅，试配不透明瓶盖。'],
      ['cap', '口红管外盖', '金属', '铝合金', '抛光 + 阳极氧化染色', 'gloss',
        '莓果红', '#99384F', basis('fin-anodizing', 50, 82), '盖身合拢后环视接缝，对比两侧光泽和色相。'],
      ['compact', '粉饼盒透明上盖', '塑料', 'AS 透明树脂', '透色注塑', 'gloss',
        '透茶棕', '#B28872', basis('mat-plastic', 15), '盖在不同深浅的粉盘上，看透色是否影响选色。'],
      ['pump', '精华瓶泵头饰圈', '塑料', 'ABS', '装饰电镀亮镍', 'gloss',
        '镜银', '#D2D1CD', basis('fin-electroplating', 50, 102), '把泵头按到底，查看活动件与亮面饰圈是否擦碰。'],
      ['insert', '护肤套装内托', '纸材', '再生纸浆', '真空吸附纸浆模塑', 'matte',
        '纸浆原色', '#C8B69C', basis('proc-pulp-molding', 74), '放入实瓶试取，检查瓶肩处的贴合和掉屑。'],
    ],
  },
  {
    id: 'interior', name: '室内空间', description: '墙面、隔断、地面和台面的纹理方向与拼接关系',
    samples: [
      ['wall', '墙面护墙板', '木材', '人造板', '印刷木纹装饰纸贴面', 'wood',
        '谷仓木', '#BA9670', basis('mat-wood', 88), '相邻墙板错开重复纹样，和门套一起看收边。'],
      ['partition', '墙面透光隔断', '玻璃', '压花玻璃', '压延成竖向条纹', 'glass',
        '芦苇青', '#A6BBB1', basis('mat-glass', 54), '白天和夜间分别背光观察，比较条纹的遮挡效果。'],
      ['floor', '地面木地板', '木材', '实木地板', '磨光上蜡', 'wood',
        '胡桃棕', '#896548', basis('method-aesthetic-and-texture', 107), '顺窗光和横窗光各铺一排，比较板缝明暗。'],
      ['inlay', '玄关地面拼花', '石材', '大理石', '水刀切割拼花', 'stone',
        '云墨灰', '#837F79', basis('proc-waterjet-cutting', 89), '先干拼转角，检查细条对缝和天然石纹走向。'],
      ['vanity', '洗手台台面', '石材', '天然大理石', '水刀切割异形盆孔', 'stone',
        '月沙白', '#DED7C9', basis('proc-waterjet-cutting', 89), '在整板上标出盆孔，避开希望保留的主纹。'],
      ['counter', '厨房操作台面', '金属', '不锈钢板', '顺长边拉丝', 'brushed',
        '钢本色', '#B0B4B2', basis('mat-metal', 54), '将台面和挡水边并排，擦拭后比较反光方向。'],
    ],
  },
  {
    id: 'display', name: '商业展陈', description: '橱窗、展台、灯箱和导视在店铺与临时展厅中的搭配',
    samples: [
      ['showcase', '珠宝展柜侧板', '玻璃', '玻璃 + PVB 胶片', '夹层玻璃热压成型', 'glass',
        '浅水青', '#C9DDDA', basis('mat-glass', 79), '靠近柜内灯带试装，从顾客视角检查倒影。'],
      ['sign', '入口导视字', '金属', '不锈钢', 'PVD 真空镀枪色膜', 'satin',
        '枪灰', '#585B60', basis('fin-pvd-ncvm', 50), '贴在实际背板上，从走道斜看文字与底色的对比。'],
      ['lightbox', '橱窗灯箱面壳', '塑料', 'PMMA 亚克力板', '真空吸塑成型', 'gloss',
        '珊瑚橙', '#EA8067', basis('proc-vacuum-thermoforming', 25), '点亮灯箱，检查拉伸较深的转角有无透白。'],
      ['wall', '展厅弧形背景墙', '木材', '多层木板', '弧形模具层压胶合', 'wood',
        '榉木黄', '#CDA782', basis('proc-wood-lamination', 99, 88), '把相邻弧段拼起，从入口看接缝是否打断木纹。'],
      ['curtain', '试衣区隔帘', '织物', '麻纱', '经纬机织成布', 'fabric',
        '陶粉', '#C59689', basis('proc-braiding', 35), '按实际褶量挂样，在橱窗背光下检查透影。'],
      ['tray', '陈列台首饰托盘', '陶瓷', '陶瓷坯体', '注浆成型 + 施釉烧成', 'ceramic',
        '雨后灰', '#A8B1B5', basis('proc-ceramic-slip-casting', 64), '将银色和金色饰品分别放上样盘，检查轮廓对比。'],
    ],
  },
  {
    id: 'outdoor', name: '户外设施', description: '街道、公园与庭院的导向、休憩和接触部件',
    samples: [
      ['post', '公园导向牌立柱', '涂层', '钢材', '静电粉末喷涂', 'matte',
        '林地绿', '#446354', basis('fin-painting', 103, 50), '在树荫和日照下对比柱身与标牌底色。'],
      ['planter', '庭院花箱', '塑料', 'PE 聚乙烯', '着色滚塑成型', 'matte',
        '赭土棕', '#B17755', basis('proc-rotational-molding', 48), '取带翻边的样段，检查口沿转角和侧壁色泽。'],
      ['bench', '长椅扶手', '金属', '铝合金', '喷砂 + 阳极氧化封孔', 'satin',
        '浅砾灰', '#A5A398', basis('fin-anodizing', 82, 50), '与座面样板拼装，试握后比较边缘和顶面的触感。'],
      ['canopy', '候车亭挡风侧板', '玻璃', '夹层玻璃', '丝网印刷点阵', 'glass',
        '海盐白', '#DCE4E3', basis('mat-glass', 50, 79), '以道路和绿化为背景，分别查看点阵的可见度。'],
      ['grip', '骑行驿站打气筒握把', '橡胶', 'TPE + 硬质塑料', '二次注塑包胶', 'rubber',
        '向日葵黄', '#E2A935', basis('mat-rubber-elastomer', 54, 66), '用干湿手分别试握，检查分型线是否压手。'],
      ['base', '移动展牌脚垫', '橡胶', '合成橡胶', '模压硫化成型', 'rubber',
        '玄武黑', '#373B3C', basis('proc-compression-molding-rubber', 24), '装上底架在不同铺地上试放，检查脚垫是否翘边。'],
    ],
  },
];

export const sceneGroups: readonly SceneGroup[] = catalog.map(({ id, name, description }) => ({ id, name, description }));

export const sceneSamples: readonly SceneSample[] = catalog.flatMap(({ id: scene, samples }) =>
  samples.map(([key, part, category, material, finish, texture, color, hex, evidence, note]) => ({
    id: `cmf-scene-${scene}-${key}`, scene, part, category, material, finish, texture, color, hex,
    name: `${color} · ${material}`, ...evidence, note,
  })));

// Saved projects predate the scene catalogue. Match the surface recipe first
// and keep colour editable without introducing new fields into project files.
export function materialTexture(item: CmfMaterial): SceneTexture {
  const match = sceneSamples.find(sample => sample.material === item.material && sample.finish === item.finish);
  if (match) return match.texture;
  const spec = item.material + ' ' + item.finish;
  if (/木纹|木皮|实木|木板|木材|胡桃木|橡木|榉木|wood/i.test(spec)) return 'wood';
  if (/大理石|石材|石英|花岗岩|marble/i.test(spec)) return 'stone';
  if (/拉丝|镜面金属|不锈钢|brushed/i.test(spec)) return 'brushed';
  if (/毛毡|帆布|织物|涤纶|针织|织网|棉|fabric/i.test(spec)) return 'fabric';
  if (/编织|碳纤维/i.test(spec)) return 'weave';
  if (/皮革|牛皮|荔枝纹|真皮|leather/i.test(spec)) return 'leather';
  if (/玻璃|透明|glass/i.test(spec)) return 'glass';
  if (/陶瓷|釉面|ceramic/i.test(spec)) return 'ceramic';
  if (/硅胶|橡胶|包胶|tpe|tpu|rubber/i.test(spec)) return 'rubber';
  if (/阳极|金属|铝|喷砂|电镀|铂金/i.test(spec)) return 'satin';
  return /亮面|亮光|高光|镜面|gloss/i.test(spec) ? 'gloss' : 'matte';
}

const sceneNames = new Map(sceneGroups.map(group => [group.id, group.name]));
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
const searchTexts = sceneSamples.map(sample => normalize([
  sceneNames.get(sample.scene), sample.part, sample.category, sample.name, sample.material.replace(/\s/g, ''),
  sample.finish, sample.color, sample.hex, sample.note, sample.reference,
].join(' ')));

export function filterSceneSamples(query: string, sceneId: string, category: string): SceneSample[] {
  const keywords = normalize(query).split(/[\s,、]+/u).filter(Boolean);
  return sceneSamples.filter((sample, index) =>
    (!sceneId || sample.scene === sceneId)
    && (!category || sample.category === category)
    && keywords.every(keyword => searchTexts[index].includes(keyword)));
}
