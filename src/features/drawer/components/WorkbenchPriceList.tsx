import { useState, useSyncExternalStore } from 'react';
import { ChevronDown, RefreshCw, Search } from 'lucide-react';
import { useCloudAccount } from '../../cloudAccountContext';
import { modelPriceList, type PriceModel } from '../../settings/modelPriceList';
import './workbenchPriceList.css';

const categories = { chat: 'Chat', image: '图片', video: '视频' };
type Category = PriceModel['modality'];

function PriceRow({ model }: { model: PriceModel }) {
  const [expanded, setExpanded] = useState(false);
  const rates = expanded ? model.rates : model.rates.slice(0, 4);
  return <tr>
    <th scope="row">{model.displayName}</th>
    <td>
      {rates.length === 0 && <span>暂无报价</span>}
      <dl>
        {rates.map(({ label, price, unit }, index) => (
          <div key={index}>
            <dt>{label}</dt>
            <dd><strong>{price}</strong> / {unit}</dd>
          </div>
        ))}
      </dl>
      {model.rates.length > 4 && (
        <button type="button" className="workbench-prices__more" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : `查看全部 ${model.rates.length} 项`}
          <ChevronDown size={13} aria-hidden />
        </button>
      )}
    </td>
  </tr>;
}

export function WorkbenchPriceList() {
  const { account, loading } = useCloudAccount();
  const read = modelPriceList.getSnapshot;
  const { models, fetchedAt, refreshing, error } = useSyncExternalStore(modelPriceList.subscribe, read, read);
  const [category, setCategory] = useState<Category>('chat');
  const [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();
  const results = models.filter(model => model.modality === category
    && (model.displayName.toLowerCase().includes(search) || model.id.toLowerCase().includes(search)));
  const time = fetchedAt && new Date(fetchedAt).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });

  if (!account) return <p role="status">{loading ? '正在加载账户…' : '登录后可查看模型价格表。'}</p>;

  return <div className="workbench-prices">
    <div className="workbench-prices__bar">
      <span role="status">{time ? `上次更新 ${time}` : '尚未获取价格'}</span>
      <button type="button" className="workbench-account__button" disabled={refreshing}
        onClick={() => void modelPriceList.refresh()}>
        <RefreshCw size={14} aria-hidden className={refreshing ? 'animate-spin' : undefined} />
        {refreshing ? '刷新中…' : '刷新'}
      </button>
    </div>
    {error && <p role="alert">{error}{time && ' 当前显示上次保存的价格。'}</p>}
    <div className="workbench-prices__bar">
      <div className="workbench-settings__choices" role="group" aria-label="模型类型">
        {(Object.keys(categories) as Category[]).map(id => (
          <button key={id} type="button" aria-pressed={id === category} onClick={() => setCategory(id)}>
            {categories[id]}
          </button>
        ))}
      </div>
      <label className="workbench-prices__search">
        <Search size={14} aria-hidden />
        <input type="search" value={query} onChange={e => setQuery(e.target.value)}
          aria-label="搜索模型" placeholder="搜索模型" />
      </label>
    </div>
    <p>公开标准价，不含会员优惠和赠送额度。{category === 'video' && '参考素材附加费按每条输出计算。'}</p>
    {results.length ? (
      <table aria-label={categories[category] + ' 模型价格表'}>
        <thead><tr>
          <th scope="col">模型（{results.length}）</th>
          <th scope="col"><div>计费项<span>单价（积分）</span></div></th>
        </tr></thead>
        <tbody>{results.map(model => <PriceRow key={model.id} model={model} />)}</tbody>
      </table>
    ) : <p className="workbench-prices__empty">
      {refreshing ? '正在获取价格…' : !time ? '暂无价格数据' : search ? '当前分类没有匹配的模型' : '当前分类暂无公开模型'}
    </p>}
  </div>;
}
