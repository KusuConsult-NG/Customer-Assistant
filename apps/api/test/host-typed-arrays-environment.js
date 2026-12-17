/**
 * Jest's node environment gives each test file its own Float32Array, and
 * onnxruntime-node's native code builds its results with Node's own, then
 * rejects them as the wrong type. This environment hands the test the host's
 * typed arrays, so the real model can run under Jest
 * (voice-local-smart-turn.spec.ts only).
 */
const { TestEnvironment } = require('jest-environment-node');

class HostTypedArraysEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    for (const name of ['Float32Array', 'Float64Array', 'Int8Array', 'Uint8Array', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'BigInt64Array', 'BigUint64Array', 'ArrayBuffer']) {
      this.global[name] = globalThis[name];
    }
  }
}

module.exports = HostTypedArraysEnvironment;
