'use strict';

const effects = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);
const componentWrappers = new Set(['memo', 'forwardRef']);
const componentOrHook = /^(?:[A-Z]|use[A-Z0-9])/;
const functions = new Set(['ArrowFunctionExpression', 'FunctionDeclaration', 'FunctionExpression']);

function propertyName(member) {
  if (member.computed) return member.property.type === 'Literal' ? member.property.value : undefined;
  return member.property.name;
}

function definitionOf(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const binding = scope.set.get(identifier.name);
    if (binding) return binding.defs[0];
  }
  return undefined;
}

function isSetTimeout(sourceCode, callee) {
  if (callee.type === 'Identifier') {
    return callee.name === 'setTimeout' && !definitionOf(sourceCode, callee);
  }
  return callee.type === 'MemberExpression' && propertyName(callee) === 'setTimeout' &&
    callee.object.type === 'Identifier' && ['window', 'globalThis'].includes(callee.object.name) &&
    !definitionOf(sourceCode, callee.object);
}

function reactFunctionName(sourceCode, callee) {
  if (callee.type === 'Identifier') {
    const definition = definitionOf(sourceCode, callee);
    if (!definition) return callee.name;
    if (definition.type === 'ImportBinding' && definition.parent.source.value === 'react') {
      return definition.node.imported?.name;
    }
  }
  if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier') {
    const definition = definitionOf(sourceCode, callee.object);
    if (definition?.type === 'ImportBinding' && definition.parent.source.value === 'react' &&
        ['ImportNamespaceSpecifier', 'ImportDefaultSpecifier'].includes(definition.node.type)) {
      return propertyName(callee);
    }
    if (!definition && callee.object.name === 'React') return propertyName(callee);
  }
  return undefined;
}

function shouldReport(sourceCode, call) {
  for (let node = call.parent; node; node = node.parent) {
    if (!functions.has(node.type)) continue;
    const parent = node.parent;
    if (parent.type === 'CallExpression' && parent.arguments[0] === node) {
      const hook = reactFunctionName(sourceCode, parent.callee);
      if (effects.has(hook)) return false;
      if (componentWrappers.has(hook)) return true;
    }
    if (parent.type === 'NewExpression' && parent.arguments[0] === node &&
        parent.callee.type === 'Identifier' && parent.callee.name === 'Promise' &&
        !definitionOf(sourceCode, parent.callee)) {
      return false;
    }
    const variableName = parent.type === 'VariableDeclarator' && parent.id.name;
    if (componentOrHook.test(node.id?.name ?? '') || componentOrHook.test(variableName || '')) {
      return true;
    }
  }
  return false;
}

module.exports = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      untrackedTimeout: 'Use useUnmountTimeouts or store the timeout ID in a ref and clear it on unmount.',
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node) {
        if (isSetTimeout(sourceCode, node.callee) && shouldReport(sourceCode, node)) {
          context.report({ node, messageId: 'untrackedTimeout' });
        }
      },
    };
  },
};
