import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import { ArrowUp, ArrowUpRight, MessageSquare, Minus, X } from 'lucide-react';
import { APP_ICON_URL } from './app/appBrand';
import type { DesktopPet, PetMotion } from './features/drawer/desktopPetTypes';
import './desktopPet.css';

function Sprite({ motion, once, onEnd }: { motion: PetMotion; once: boolean; onEnd: () => void }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (motion.frames === 1 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const start = performance.now();
    let request: number;
    const tick = (now: number) => {
      const elapsed = Math.floor((now - start) * motion.fps / 1000);
      setFrame(once ? Math.min(elapsed, motion.frames - 1) : elapsed % motion.frames);
      if (!once || elapsed < motion.frames - 1) request = requestAnimationFrame(tick);
    };
    request = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(request);
  }, [motion, once]);
  if (motion.url.startsWith('data:video/webm;')) {
    return <video src={motion.url} autoPlay muted playsInline loop={!once} onEnded={onEnd} onError={onEnd} />;
  }
  if (motion.frames === 1) return <img src={motion.url} alt="" draggable={false} />;
  const rows = Math.ceil(motion.frames / motion.columns);
  return <span className="desktop-pet__sprite" style={{
    backgroundImage: 'url(' + motion.url + ')',
    backgroundSize: (motion.columns * 100) + '% ' + (rows * 100) + '%',
    backgroundPosition: (motion.columns > 1 ? frame % motion.columns / (motion.columns - 1) * 100 : 0)
      + '% ' + (rows > 1 ? Math.floor(frame / motion.columns) / (rows - 1) * 100 : 0) + '%',
  }} />;
}

type PetReaction = 'tap' | 'drag' | 'typing';

function DesktopPetWindow() {
  const [pet, setPet] = useState<DesktopPet | null>(null);
  const [playing, setPlaying] = useState(false);
  const [revision, setRevision] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [activity, setActivity] = useState({ title: '', busy: false, waiting: false });
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<{ user: string; answer?: string }[]>([]);
  const [sending, setSending] = useState(false);
  const [pose, setPose] = useState<PetReaction | null>(null);
  const poseTimer = useRef<number | undefined>(undefined);
  const figure = useRef<HTMLButtonElement>(null);
  const reaction = useRef<Animation | null>(null);
  const side = useRef(1);
  function reactTo(kind: PetReaction) {
    const sprite = figure.current?.firstElementChild;
    if (!sprite) return;
    window.clearTimeout(poseTimer.current);
    setPose(kind);
    poseTimer.current = window.setTimeout(() => setPose(null), kind === 'typing' ? 170 : 400);
    reaction.current?.cancel();
    side.current *= -1;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const pose = kind === 'typing' ? `translateY(3%) rotate(${side.current * 5}deg) scale(.98, .95)`
      : kind === 'drag' ? `rotate(${side.current * 11}deg) scale(.92, 1.06)`
      : 'translateY(-8%) scale(1.05, .96)';
    const frames = reduced ? [{ opacity: 1 }, { opacity: .78 }, { opacity: 1 }]
      : [{ transform: 'none' }, { transform: pose, offset: .35 }, { transform: 'none' }];
    reaction.current = sprite.animate(frames, { duration: kind === 'typing' ? 165 : 340, easing: 'ease-out' });
  }
  const log = useRef<HTMLDivElement>(null);
  const focusInput = useRef<HTMLTextAreaElement>(null);
  const press = useRef<{ x: number; y: number; dragging: boolean } | undefined>(undefined);
  useEffect(() => {
    let live = true;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void invoke<DesktopPet | null>('desktop_pet_get').then(value => {
        if (!live || current !== revision) return;
        window.clearTimeout(poseTimer.current);
        setPose(null);
        setPet(value);
        setExpanded(false);
        if (!value) { setMessages([]); setInput(''); }
        setPlaying(false);
        setRevision(value => value + 1);
      }).catch(error => console.warn('读取桌宠失败', error));
    };
    const typing = listen('desktop-pet-typing', () => { if (live) reactTo('typing'); });
    const subscription = listen('desktop-pet-changed', refresh);
    void subscription.then(refresh).catch(refresh);
    const follow = listen<typeof activity>('desktop-pet-activity', event => setActivity(event.payload));
    void follow.then(async () => {
      const value = await invoke<typeof activity>('desktop_pet_activity');
      if (live) setActivity(value);
    }).catch(() => {});
    return () => {
      live = false;
      void typing.then(dispose => dispose()).catch(() => {});
      reaction.current?.cancel();
      window.clearTimeout(poseTimer.current);
      void subscription.then(dispose => dispose()).catch(() => {});
      void follow.then(dispose => dispose()).catch(() => {});
    };
  }, []);
  useEffect(() => {
    if (!playing) return;
    const motion = pet?.active;
    if (motion?.url.startsWith('data:video/webm;')) return;
    const duration = motion && motion.frames > 1 ? motion.frames / motion.fps * 1000 : motion ? 2000 : 420;
    const timer = window.setTimeout(() => setPlaying(false), duration);
    return () => window.clearTimeout(timer);
  }, [playing, pet]);
  useEffect(() => { if (activity.busy) setPlaying(false); }, [activity.busy]);
  useEffect(() => { if (expanded) focusInput.current?.focus(); }, [expanded]);
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [messages, sending, expanded]);
  async function toggle(expanded: boolean) {
    try { await invoke('desktop_pet_panel', { expanded }); setExpanded(expanded); } catch { /* The pet may have been hidden. */ }
  }
  async function send() {
    const text = input.trim();
    if (!text || sending) return;
    setInput('');
    setSending(true);
    setMessages(previous => [...previous.slice(-19), { user: text }]);
    let answer: string;
    try { answer = await invoke<string>('desktop_pet_send', { text }); }
    catch (error) { answer = typeof error === 'string' ? error : '请到主聊天查看回复。'; }
    finally { setSending(false); }
    setMessages(previous => previous.map((message, index) => index === previous.length - 1 && !message.answer ? { ...message, answer } : message));
  }
  if (!pet) return null;
  const activeMotion = Boolean((playing || activity.busy) && pet.active);
  const motion = (pose && pet[pose]) || (activeMotion ? pet.active : pet.idle);
  const status = activity.waiting ? '等待你确认' : activity.busy ? '正在处理会话' : activity.title ? '当前会话已就绪' : '发送消息开始聊天';
  return <main aria-label={pet.label} className="desktop-pet" data-expanded={expanded} data-busy={activity.busy}>
    <button ref={figure} className="desktop-pet__figure" type="button" aria-label={pet.label}
      title={status} onDoubleClick={() => void toggle(!expanded)}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        press.current = { x: event.clientX, y: event.clientY, dragging: false };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const start = press.current;
        if (!start || start.dragging || event.buttons !== 1 || Math.hypot(event.clientX - start.x, event.clientY - start.y) < 5) return;
        start.dragging = true;
        reactTo('drag');
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        void invoke('desktop_pet_drag').catch(() => {});
      }}
      onPointerCancel={() => { if (press.current) press.current.dragging = true; }}
      onClick={event => {
        if (event.detail === 0 || !press.current?.dragging) { reactTo('tap'); setPlaying(true); }
        if (event.detail === 0) void toggle(!expanded);
        press.current = undefined;
      }}>
      {motion ? <Sprite key={revision + ':' + activeMotion} motion={motion} once={activeMotion && !activity.busy} onEnd={() => setPlaying(false)} />
        : <img className={'desktop-pet__lamp' + (playing ? ' desktop-pet__lamp--active' : '')} src={APP_ICON_URL} alt="" draggable={false} />}
    </button>
    {expanded ? <section className="desktop-pet__chat" aria-label="桌宠聊天">
      <header className="desktop-pet__header">
        <div><b>{pet.label}</b><small title={activity.title}>{activity.title || status}</small></div>
        <button type="button" title="打开主聊天" aria-label="打开主聊天" onClick={() => void invoke('desktop_pet_open_chat').catch(() => {})}><ArrowUpRight size={17} /></button>
        <button type="button" title="收起聊天" aria-label="收起聊天" onClick={() => void toggle(false)}><Minus size={16} /></button>
      </header>
      <p className="desktop-pet__status" role="status"><i />{status}</p>
      <div className="desktop-pet__messages" ref={log} role="log">
        {!messages.length && <p className="desktop-pet__empty">桌宠消息会发送到当前会话。在主窗口也能接着聊。</p>}
        {messages.map(({ user, answer }, index) => <div className="desktop-pet__turn" key={index}>
          <p className="desktop-pet__user">{user}</p>{answer && <p className="desktop-pet__reply">{answer}</p>}
        </div>)}
      </div>
      <form className="desktop-pet__composer" onSubmit={event => { event.preventDefault(); void send(); }}>
        <textarea ref={focusInput} value={input} aria-label="给桌宠发消息" placeholder="给桌宠发消息" maxLength={3000}
          onChange={event => setInput(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); }
          }} />
        <button type="submit" disabled={!input.trim() || sending || activity.busy} title="发送到主会话" aria-label="发送"><ArrowUp size={17} /></button>
      </form>
    </section> : <button className="desktop-pet__talk" type="button" title="和桌宠聊天" aria-label="和桌宠聊天"
      onClick={() => void toggle(true)}><MessageSquare size={14} /></button>}
    <button className="desktop-pet__close" type="button" title="隐藏桌宠" aria-label="隐藏桌宠"
      onClick={() => void invoke('desktop_pet_hide').catch(() => {})}><X size={14} /></button>
  </main>;
}

createRoot(document.getElementById('root')!).render(<DesktopPetWindow />);
