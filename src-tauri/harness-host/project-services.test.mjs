import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { realpath } from 'node:fs/promises';
import { toNamespacedPath } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local';
import { createProjectServices } from './features/project-services.mjs';

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('real DSH process reaches a loopback port, streams output and stops its process range', async t => {
  const ctx = new Context();
  await ctx.plugin(SubprocessLocal);
  const service = createProjectServices();
  t.after(async () => { await service.close(); await ctx.fiber.dispose(); });
  const root = toNamespacedPath(await realpath(process.cwd()));
  const conversationId = 'project-service-a';
  const request = (operation, args = {}) => service.operate(ctx, { operation, conversationId, root, ...args });
  const port = await freePort();
  const script = `require('node:net').createServer(s => s.end()).listen(${port},'127.0.0.1',()=>console.log('fixture-ready'))`;
  const { id: serviceId } = await request('service_start', { argv: [process.execPath, '-e', script], port });
  assert.equal((await request('service_list')).length, 1);
  await assert.rejects(request('service_stop', { serviceId, conversationId: 'another-project' }), /没有这项服务/);
  await assert.rejects(request('service_start', { argv: [process.execPath, '-e', script], port }), /端口已被占用/);
  await assert.rejects(request('service_start', { argv: [process.execPath, '-e', script], port, directory: '..' }), /项目之外/);
  let result;
  for (let attempt = 0; attempt < 60; attempt++) {
    result = await request('service_poll', { serviceId });
    if (result.status === 'ready' && result.stdout.text.includes('fixture-ready')) break;
    await delay(75);
  }
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.match(result.stdout.text, /fixture-ready/);
  assert.equal((await request('service_poll', { serviceId, stdoutOffset: result.stdout.nextOffset })).stdout.text, '');
  assert.equal((await request('service_stop', { serviceId })).status, 'stopped');
  assert.equal((await request('service_poll', { serviceId })).status, 'stopped');
  const reuse = createServer();
  await new Promise((resolve, reject) => reuse.once('error', reject).listen(port, '127.0.0.1', resolve));
  await new Promise(resolve => reuse.close(resolve));
});
