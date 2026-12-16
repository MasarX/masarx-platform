'use strict';
// Jest 29 --listTests only lists files. Circus run_start exposes the expanded
// registration tree before focus, name filtering, hooks or concurrent tests.
module.exports = async function discover(globalConfig, config, environment, ...args) {
  const runner = require(require.resolve('jest-circus/runner', { paths: [config.rootDir] }));
  const original = environment.handleTestEvent?.bind(environment);
  function collect(node) {
    if (node.mode === 'only' || node.mode === 'skip' || node.mode === 'todo') {
      throw new Error('Unauthorized Jest focus, skip or todo');
    }
    if (node.type === 'describeBlock') node.children.forEach(collect);
    node.concurrent = false;
    node.mode = 'skip';
  }
  environment.handleTestEvent = async (event, state) => {
    await original?.(event, state);
    if (event.name !== 'run_start') return;
    if (state.testNamePattern || state.hasFocusedTests) throw new Error('Filtered Jest discovery');
    collect(state.rootDescribeBlock);
  };
  return runner(globalConfig, config, environment, ...args);
};
