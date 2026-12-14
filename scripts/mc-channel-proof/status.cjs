#!/usr/bin/env node
'use strict'
// 읽기 전용 상태 보기: run/ 의 ARM·sent·done·result 와 adapter.log 마지막 줄들. (TOKEN 값은 출력하지 않는다)
const fs = require('fs')
const path = require('path')
const P = require('./adapter.cjs')
const root = P.DEFAULT_ROOT
const rd = (n) => { try { return JSON.parse(fs.readFileSync(path.join(root, n), 'utf8')) } catch (e) { return e.code === 'ENOENT' ? null : 'unreadable' } }
const out = { root, arm: rd('ARM'), sent_1: rd('sent-1.json'), done_1: rd('done-1.json'), sent_2: rd('sent-2.json'), done_2: rd('done-2.json'), result: rd('result.json'), stop: fs.existsSync(path.join(root, 'STOP')) }
let tail = []; try { tail = fs.readFileSync(path.join(root, 'adapter.log'), 'utf8').trim().split('\n').slice(-8) } catch (e) {}
console.log(JSON.stringify(out, null, 1)); if (tail.length) console.log('--- adapter.log tail\n' + tail.join('\n'))
