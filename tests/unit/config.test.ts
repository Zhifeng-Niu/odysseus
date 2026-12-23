import { describe, expect, it } from 'vitest';
import { loadConfig, MissingConfigError } from '../../src/config.js';

describe('loadConfig', () => {
  it('throws MissingConfigError naming the variable when the API key is absent', () => {
    expect(() => loadConfig({})).toThrow(MissingConfigError);
    expect(() => loadConfig({ ODYSSEUS_LLM_API_KEY: '   ' })).toThrow(
      /ODYSSEUS_LLM_API_KEY/
    );
  });

  it('applies the default model and base URL when only the key is set', () => {
    const cfg = loadConfig({ ODYSSEUS_LLM_API_KEY: ' k ' });

    expect(cfg).toEqual({
      apiKey: 'k',
      model: 'glm-5.2',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      debug: false,
    });
  });

  it('reads model, base URL and debug from the environment', () => {
    const cfg = loadConfig({
      ODYSSEUS_LLM_API_KEY: 'k',
      ODYSSEUS_LLM_MODEL: 'glm-x',
      ODYSSEUS_LLM_BASE_URL: 'https://example.test/v1',
      ODYSSEUS_DEBUG: '1',
    });

    expect(cfg.model).toBe('glm-x');
    expect(cfg.baseUrl).toBe('https://example.test/v1');
    expect(cfg.debug).toBe(true);
  });
});
