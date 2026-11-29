import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const source = new URL('../../src-tauri/src/', import.meta.url);
const read = file => readFileSync(new URL(file, source), 'utf8');
const main = read('main.rs');
const wallet = read('commands/license.rs');
const registry = main.match(/\.invoke_handler\(tauri::generate_handler!\[([\s\S]*?)\]\)/)?.[1];
assert.ok(registry, 'missing production Tauri registry');
const commands = new Set(registry.split(',').map(value => value.trim().split('::').at(-1)));

function functionBody(module, name) {
  const match = module.match(new RegExp(`\\bfn ${name}\\b[\\s\\S]*?^}`, 'm'));
  assert.ok(match, `missing function ${name}`);
  return match[0];
}

test('retired provider, credential and Codex commands stay unregistered', () => {
  const retired = [
    'get_byok_unlock_status', 'activate_byok_unlock', 'deactivate_byok_unlock',
    'agent_test_api_connection', 'agent_query_api_balance', 'agent_install_codex', 'agent_open_auth_url',
    'get_ai_json', 'get_ai_text', 'get_ai_image_content', 'post_ai_json', 'post_ai_text',
    'post_ai_image_edit', 'upload_xais_reference_images', 'check_newapi_reference_urls_ready',
    'query_canvas_api_balance', 'test_canvas_api_connection', 'get_openai_compatible_models',
    'get_siliconflow_vision_models', 'load_ai_analysis_config', 'save_ai_analysis_config',
    'describe_image_for_search',
  ];
  for (const command of retired) {
    assert.equal(commands.has(command), false, command);
    assert.doesNotMatch(main, new RegExp(`\\bfn ${command}\\b`));
  }
  assert.ok(![...commands].some(name => name.startsWith('agent_codex_')));
  for (const file of ['ai_credentials.rs', 'ai_gateway/mod.rs', 'ai_gateway/router.rs']) {
    assert.equal(existsSync(new URL(file, source)), false, file);
  }
  assert.doesNotMatch(main, /ai_analysis_config\.json|byok_unlock\.machine|canvas_request_profile/);
});

test('paid media submissions take the authenticated wallet route', () => {
  const paid = {
    generate_cloud_images: '/v1/ai/images/generations',
    generate_cloud_videos: '/v1/ai/videos',
    generate_cloud_music: '/v1/ai/music/generations',
    submit_cloud_canvas_layer: '/v1/ai/canvas-layers',
  };
  for (const [name, route] of Object.entries(paid)) {
    assert.ok(commands.has(name), name);
    const body = functionBody(wallet, name);
    assert.match(body, /cloud_access_token\(&app_handle\)\.await[^;]*\?;/);
    assert.ok(body.includes(`"${route}"`), name);
    assert.match(body, /post_cloud_with_bearer_timeout/);
  }
  assert.match(wallet, /const CLOUD_API_BASE_URL: &str = "https:\/\/api\.unmind\.art";/);
  const send = functionBody(wallet, 'post_cloud_with_bearer_timeout');
  assert.ok(send.includes('format!("{CLOUD_API_BASE_URL}{path}")'));
  assert.match(send, /\.bearer_auth\(access_token\)/);
  assert.match(send, /"x-wallet-protocol"/);
});

test('wallet uploads, DSH and local tools remain reachable without the vendor gateway', () => {
  for (const command of [
    'upload_wallet_reference_images', 'get_cloud_image_models', 'get_cloud_video_status',
    'get_cloud_music_generation_by_request', 'desktop_dsh_turn', 'desktop_dsh_tool_result',
    'agent_ack_wallet_task', 'desktop_harness_local_tool', 'rhino_headless_mcp_call',
    'eagle_api_get', 'describe_image_for_search_local_vlm',
  ]) assert.ok(commands.has(command), command);
  const upload = functionBody(main, 'upload_wallet_reference_image');
  assert.match(upload, /reference-images\/upload-ticket/);
  assert.match(upload, /\.bearer_auth\(access_token\)/);
  const local = functionBody(main, 'describe_image_for_search_local_vlm');
  assert.match(local, /require_local_ollama_model\([^;]+\)\?;[\s\S]+image_source_to_ollama_base64/);
  assert.match(functionBody(main, 'ollama_loopback_client'), /\.redirect\(Policy::none\(\)\)/);
});
