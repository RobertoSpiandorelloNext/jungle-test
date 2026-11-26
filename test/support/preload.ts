// Loaded by bunfig.toml before any test file. Decorator metadata emitted by Bun
// is silently dropped if reflect-metadata is not installed before classes load.
import 'reflect-metadata';
import { setDefaultTimeout } from 'bun:test';

setDefaultTimeout(30_000);
