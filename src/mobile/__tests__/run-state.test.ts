import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getConversationTimeGroup, getRunStateLabel } from '../utils.js';

describe('mobile runState formatting & grouping for subagent waiting', () => {
  it('formats single and multiple waiting subagents distinct from direct running and idle', () => {
    assert.equal(getRunStateLabel('RUN_STATE_RUNNING'), '运行中');
    assert.equal(
      getRunStateLabel('RUN_STATE_RUNNING', { waitingForSubagents: false, activeSubagentCount: 0 }),
      '运行中',
    );
    assert.equal(
      getRunStateLabel('RUN_STATE_RUNNING', { waitingForSubagents: true, activeSubagentCount: 1 }),
      '等待子代理',
    );
    assert.equal(
      getRunStateLabel('RUN_STATE_RUNNING', { waitingForSubagents: true, activeSubagentCount: 3 }),
      '等待子代理 (3)',
    );
    assert.equal(getRunStateLabel('RUN_STATE_CANCELLING'), '取消中');
    assert.equal(getRunStateLabel('RUN_STATE_IDLE'), '空闲');
    assert.equal(getRunStateLabel('RUN_STATE_UNKNOWN'), '未知');
  });

  it('places waiting-for-subagent conversations into the running drawer group', () => {
    assert.equal(
      getConversationTimeGroup({
        runState: 'RUN_STATE_RUNNING',
        updateTime: '2020-01-01T00:00:00Z',
      }),
      'running',
    );
    assert.equal(
      getConversationTimeGroup({
        runState: 'RUN_STATE_IDLE',
        updateTime: '2020-01-01T00:00:00Z',
      }),
      'earlier',
    );
  });
});
