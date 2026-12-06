/**
 * Directory entry for `node --test viewer/`. Same convention as m3/index.mjs: importing the
 * suites registers them with node:test. The files are also valid on their own.
 */
import './api.test.mjs';
import './html.test.mjs';
import './cli.test.mjs';
import './hearth.e2e.test.mjs';
import './gate.test.mjs';
