import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  resolveDraftProjectAfterFilterChange,
  resolveNewChatDraftProjectId,
  UNASSOCIATED_PROJECT_ID,
} from '../utils.js';

const PROJECTS = [
  { id: 'proj-alpha' },
  { id: 'proj-beta' },
  { id: 'proj-gamma' },
];

describe('mobile left-drawer project filter -> composer draft project sync', () => {
  it('syncs draft project immediately when selecting a specific project folder in the left drawer', () => {
    assert.equal(
      resolveDraftProjectAfterFilterChange('proj-beta', 'proj-alpha'),
      'proj-beta',
    );
    assert.equal(
      resolveDraftProjectAfterFilterChange('proj-beta', ''),
      'proj-beta',
    );
  });

  it('preserves existing draft project when switching the left drawer filter back to 全部', () => {
    assert.equal(
      resolveDraftProjectAfterFilterChange('', 'proj-beta'),
      'proj-beta',
    );
    assert.equal(
      resolveDraftProjectAfterFilterChange(UNASSOCIATED_PROJECT_ID, 'proj-beta'),
      'proj-beta',
    );
  });

  it('uses the active drawer project when clicking 新对话 from the left drawer (remember_last & none)', () => {
    assert.equal(
      resolveNewChatDraftProjectId({
        source: 'drawer',
        drawerFilterProjectId: 'proj-beta',
        currentDraftProjectId: 'proj-alpha',
        lastProjectId: 'proj-alpha',
        defaultProjectMode: 'remember_last',
        projects: PROJECTS,
      }),
      'proj-beta',
    );

    assert.equal(
      resolveNewChatDraftProjectId({
        source: 'drawer',
        drawerFilterProjectId: 'proj-beta',
        currentDraftProjectId: '',
        lastProjectId: '',
        defaultProjectMode: 'none',
        projects: PROJECTS,
      }),
      'proj-beta',
    );
  });

  it('falls back to defaultProjectMode when clicking 新对话 with 全部 selected in the drawer', () => {
    assert.equal(
      resolveNewChatDraftProjectId({
        source: 'drawer',
        drawerFilterProjectId: '',
        currentDraftProjectId: 'proj-alpha',
        lastProjectId: 'proj-alpha',
        defaultProjectMode: 'remember_last',
        projects: PROJECTS,
      }),
      'proj-alpha',
    );

    assert.equal(
      resolveNewChatDraftProjectId({
        source: 'drawer',
        drawerFilterProjectId: '',
        currentDraftProjectId: 'proj-beta',
        lastProjectId: 'proj-beta',
        defaultProjectMode: 'none',
        projects: PROJECTS,
      }),
      '',
    );
  });

  it('respects explicit bottom-left overrides when clicking + from ActiveChatView header', () => {
    // User filtered drawer to proj-beta, then manually overrode bottom-left pill to proj-gamma
    assert.equal(
      resolveNewChatDraftProjectId({
        source: 'header',
        drawerFilterProjectId: 'proj-beta',
        currentDraftProjectId: 'proj-gamma',
        lastProjectId: 'proj-gamma',
        defaultProjectMode: 'remember_last',
        projects: PROJECTS,
      }),
      'proj-gamma',
    );

    // User explicitly picked 未归属项目 ('') in remember_last mode
    assert.equal(
      resolveNewChatDraftProjectId({
        source: 'header',
        drawerFilterProjectId: 'proj-beta',
        currentDraftProjectId: '',
        lastProjectId: '',
        defaultProjectMode: 'remember_last',
        projects: PROJECTS,
      }),
      '',
    );

    // Under defaultProjectMode = none, header + still honors active drawer folder
    assert.equal(
      resolveNewChatDraftProjectId({
        source: 'header',
        drawerFilterProjectId: 'proj-beta',
        currentDraftProjectId: 'proj-beta',
        lastProjectId: '',
        defaultProjectMode: 'none',
        projects: PROJECTS,
      }),
      'proj-beta',
    );
  });

  it('falls back cleanly when a saved or filtered project no longer exists', () => {
    assert.equal(
      resolveNewChatDraftProjectId({
        source: 'drawer',
        drawerFilterProjectId: 'proj-deleted',
        currentDraftProjectId: 'proj-deleted',
        lastProjectId: 'proj-alpha',
        defaultProjectMode: 'remember_last',
        projects: PROJECTS,
      }),
      'proj-alpha',
    );

    assert.equal(
      resolveNewChatDraftProjectId({
        source: 'header',
        drawerFilterProjectId: 'proj-deleted',
        currentDraftProjectId: 'proj-deleted',
        lastProjectId: 'proj-deleted',
        defaultProjectMode: 'remember_last',
        projects: PROJECTS,
      }),
      '',
    );
  });
});
