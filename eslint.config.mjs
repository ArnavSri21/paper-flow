import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'target/**/*', 'android-app/**/*', 'crates/**/*', 'public/**/*', 'wasm/**/*', 'index.html', 'sw.js']
  },
  firebaseRulesPlugin.configs['flat/recommended']
];
