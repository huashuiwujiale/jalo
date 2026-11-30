import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SettingsService } from '../electron/settings-service';
import { defaults, type Settings } from '../shared/types';

test('SettingsService caches decrypted settings and preserves encrypted token when decryption fails', () => {
  let saved: Settings = { ...defaults, model: 'm1', token: 'encrypted:' + Buffer.from('secret-123').toString('base64') };
  let readCalls = 0, decryptCalls = 0, decryptShouldFail = false, errorCount = 0;

  const store = {
    settings: () => { readCalls++; return { ...saved }; },
    putSettings: (next: Settings) => { saved = { ...next }; },
  };
  const crypto = {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text, 'utf8'),
    decryptString: (buf: Buffer) => {
      decryptCalls++;
      if (decryptShouldFail) throw new Error('keychain locked');
      return buf.toString('utf8');
    },
  };

  const service = new SettingsService(store, crypto, () => { errorCount++; });
  assert.equal(service.get().token, 'secret-123');
  assert.equal(service.get().token, 'secret-123');
  assert.equal(readCalls, 1);
  assert.equal(decryptCalls, 1);

  // 保存新设置时立即加密并更新内存缓存
  service.save({ ...defaults, model: 'm2', token: 'new-token' });
  assert.ok(saved.token.startsWith('encrypted:'));
  assert.equal(service.get().token, 'new-token');
  assert.equal(readCalls, 1);

  // 解密失败时触发回调，且修改其他配置不会静默清空原有加密令牌
  decryptShouldFail = true;
  const failing = new SettingsService(store, crypto, () => { errorCount++; });
  const degraded = failing.get();
  assert.equal(degraded.token, '');
  assert.equal(errorCount, 1);
  const previousCipher = saved.token;
  failing.save({ ...degraded, model: 'm3' });
  assert.equal(saved.token, previousCipher);
});
