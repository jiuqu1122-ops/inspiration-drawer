import { invoke, isTauri } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import { CmfMobileSam, type SegmentPoint } from './cmfMobileSam';
import type { CmfView } from './cmfProject';

type ModelState = 'checking' | 'missing' | 'installed' | 'loading' | 'ready';
const emptyPoints: SegmentPoint[] = [];

export function useCmfSegmentation(view: CmfView | undefined, active: boolean) {
  const [model, setModel] = useState<ModelState>('checking');
  const [points, setPoints] = useState(emptyPoints);
  const [preview, setPreview] = useState<{ points: SegmentPoint[]; mask: string }>();
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState('');
  const runner = useRef<CmfMobileSam | null>(null);
  const queue = useRef(Promise.resolve());

  useEffect(() => {
    let mounted = true;
    if (isTauri()) {
      void invoke<boolean>('cmf_models_installed').then(installed => {
        if (mounted) setModel(installed ? 'installed' : 'missing');
      }).catch(() => { if (mounted) setModel('missing'); });
    } else setModel('missing');
    return () => {
      mounted = false;
      runner.current?.dispose();
      runner.current = null;
    };
  }, []);

  async function load(download: boolean) {
    if (runner.current || !isTauri()) return;
    const worker = new CmfMobileSam();
    runner.current = worker;
    setModel('loading');
    setError('');
    try {
      await worker.load(download);
      if (runner.current === worker) setModel('ready');
    } catch (cause) {
      worker.dispose();
      if (runner.current !== worker) return;
      runner.current = null;
      setModel('missing');
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  useEffect(() => {
    if (active && model === 'installed') void load(false);
  }, [active, model]);

  useEffect(() => {
    const worker = runner.current;
    if (!active || !worker || !view || model !== 'ready' || !points.length) {
      setProcessing(false);
      return;
    }
    let superseded = false;
    setError('');
    setProcessing(true);
    queue.current = queue.current.then(async () => {
      if (superseded) return;
      try {
        const mask = await worker.segment(view, points);
        if (!superseded) setPreview({ points, mask });
      } catch (cause) {
        if (!superseded) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (!superseded) setProcessing(false);
      }
    });
    return () => { superseded = true; };
  }, [active, model, points, view]);

  function reset() {
    setPoints(emptyPoints);
    setPreview(undefined);
    setError('');
  }

  return {
    model, load, points, setPoints, reset, processing, error,
    displayMask: points.length ? preview?.mask : undefined,
    confirmedMask: preview?.points === points ? preview.mask : undefined,
  };
}
