// SPDX-License-Identifier: GPL-3.0-only

import './app.css';
import { mountApp } from './shell.js';

const root = document.getElementById('app');
if (root !== null) {
  void mountApp(root);
}
