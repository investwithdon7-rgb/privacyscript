import { describe, expect, it } from 'vitest';
import manifest from '../../models/manifest.json';
import { modelDir, prepareModelFile } from '@/engine/model-assets';

describe('model assets', () => {
  it('serves each model from a folder named after its pinned revision', () => {
    for (const m of manifest.models) expect(modelDir(m.id)).toBe(`${m.id}@${m.revision.slice(0, 12)}`);
  });
  it('refuses a model file that is not pinned', async () => {
    await expect(prepareModelFile('/privacyscript/models/Some/other@123/onnx/model.onnx')).rejects.toThrow(/pinned/);
  });
});
