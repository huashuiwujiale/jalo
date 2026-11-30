import type { safeStorage } from 'electron';
import type { Settings } from '../shared/types';
import { settingsSchema } from '../shared/validation';
import type { Store } from './store';

type SafeCrypto = Pick<typeof safeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'>;

/** 缓存解密后的设置副本，避免每次广播与快照反复查库和访问系统钥匙串；并在解密失败时保护原密文。 */
export class SettingsService {
  private cached?: Settings;
  private failedEncryptedToken?: string;
  constructor(
    private store: Pick<Store, 'settings' | 'putSettings'>,
    private crypto: SafeCrypto,
    private onDecryptError?: (error: unknown) => void,
  ) {}
  get(): Settings {
    if (this.cached) return { ...this.cached };
    const saved = this.store.settings();
    if (saved.token.startsWith('encrypted:')) {
      try {
        saved.token = this.crypto.decryptString(Buffer.from(saved.token.slice(10), 'base64'));
        this.failedEncryptedToken = undefined;
      } catch (error) {
        this.failedEncryptedToken = saved.token;
        saved.token = '';
        this.onDecryptError?.(error);
      }
    }
    this.cached = { ...saved };
    return { ...this.cached };
  }
  save(raw: unknown): Settings {
    const value = settingsSchema.parse(raw);
    const stored = { ...value };
    if (value.token) {
      if (!this.crypto.isEncryptionAvailable()) throw new Error('系统密钥存储不可用，无法保存访问令牌');
      stored.token = 'encrypted:' + this.crypto.encryptString(value.token).toString('base64');
      this.failedEncryptedToken = undefined;
    } else if (this.failedEncryptedToken) {
      // 上次解密失败时，保留原加密令牌，防止用户修改其他设置时误将令牌清空。
      stored.token = this.failedEncryptedToken;
    }
    this.store.putSettings(stored);
    this.cached = { ...value };
    return { ...this.cached };
  }
}
