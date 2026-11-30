import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { APP_ICON_URL } from './app/appBrand';
import type { DesktopPet, PetMotion } from './features/drawer/desktopPetTypes';
import './desktopPet.css';

function Sprite({ motion, once }: { motion: PetMotion; once: boolean }) {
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
  if (motion.frames === 1) return <img src={motion.url} alt="" draggable={false} />;
  const rows = Math.ceil(motion.frames / motion.columns);
  return <span className="desktop-pet__sprite" style={{
    backgroundImage: 'url(' + motion.url + ')',
    backgroundSize: (motion.columns * 100) + '% ' + (rows * 100) + '%',
    backgroundPosition: (motion.columns > 1 ? frame % motion.columns / (motion.columns - 1) * 100 : 0)
      + '% ' + (rows > 1 ? Math.floor(frame / motion.columns) / (rows - 1) * 100 : 0) + '%',
  }} />;
}

function DesktopPetWindow() {
  const [pet, setPet] = useState<DesktopPet | null>(null);
  const [playing, setPlaying] = useState(false);
  const [revision, setRevision] = useState(0);
  const press = useRef<{ x: number; y: number; dragging: boolean } | undefined>(undefined);
  useEffect(() => {
    let live = true;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void invoke<DesktopPet | null>('desktop_pet_get').then(value => {
        if (!live || current !== revision) return;
        setPet(value);
        setPlaying(false);
        setRevision(value => value + 1);
      }).catch(error => console.warn('读取桌宠失败', error));
    };
    const subscription = listen('desktop-pet-changed', refresh);
    void subscription.then(refresh).catch(refresh);
    return () => {
      live = false;
      void subscription.then(dispose => dispose()).catch(() => {});
    };
  }, []);
  useEffect(() => {
    if (!playing) return;
    const motion = pet?.active;
    const duration = motion && motion.frames > 1 ? motion.frames / motion.fps * 1000 : motion ? 2000 : 420;
    const timer = window.setTimeout(() => setPlaying(false), duration);
    return () => window.clearTimeout(timer);
  }, [playing, pet]);
  if (!pet) return null;
  const motion = playing ? pet.active ?? pet.idle : pet.idle;
  return <main aria-label={pet.label} className="desktop-pet">
    <button className="desktop-pet__figure" type="button" aria-label={pet.label}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        press.current = { x: event.clientX, y: event.clientY, dragging: false };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const start = press.current;
        if (!start || start.dragging || event.buttons !== 1 || Math.hypot(event.clientX - start.x, event.clientY - start.y) < 5) return;
        start.dragging = true;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        void invoke('desktop_pet_drag').catch(() => {});
      }}
      onPointerCancel={() => { if (press.current) press.current.dragging = true; }}
      onClick={event => {
        if (event.detail === 0 || !press.current?.dragging) setPlaying(true);
        press.current = undefined;
      }}>
      {motion ? <Sprite key={revision + ':' + Boolean(playing && pet.active)} motion={motion} once={Boolean(playing && pet.active)} />
        : <img className={'desktop-pet__lamp' + (playing ? ' desktop-pet__lamp--active' : '')} src={APP_ICON_URL} alt="" draggable={false} />}
    </button>
    <button className="desktop-pet__close" type="button" title="隐藏桌宠" aria-label="隐藏桌宠"
      onClick={() => void invoke('desktop_pet_hide').catch(() => {})}><X size={14} /></button>
  </main>;
}

createRoot(document.getElementById('root')!).render(<DesktopPetWindow />);
