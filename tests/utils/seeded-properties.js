function readInteger(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a decimal integer between ${min} and ${max}`);
  }
  return value;
}

function readPropertySettings(env = process.env) {
  return {
    seed: readInteger(env, 'PROPERTY_TEST_SEED', 0x392, 0, 0xffffffff),
    runs: readInteger(env, 'PROPERTY_TEST_RUNS', 64, 1, 10_000),
  };
}

function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function forEachCase(generate, check, { seed, runs } = readPropertySettings()) {
  const next = seededRandom(seed);
  for (let index = 1; index <= runs; index++) {
    const input = generate(next);
    try {
      check(input);
    } catch (error) {
      const replay = `PROPERTY_TEST_SEED=${seed} PROPERTY_TEST_RUNS=${runs}`;
      throw new Error(`${replay} case ${index} input ${JSON.stringify(input)}\n${error.message}`, { cause: error });
    }
  }
}

module.exports = { forEachCase, readPropertySettings };
