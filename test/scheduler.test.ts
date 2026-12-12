import test from 'node:test';
import assert from 'node:assert/strict';
import { validateGraph, nextReadyTask, applyChange } from '../src/scheduler.js';
import type { ChangePlan, Task, Specification } from '../src/types.js';

const task = (id: string, dependsOn: string[] = [], state: Task['state'] = 'pending', criteriaIds = ['AC-1']): Task => ({
  id, title: `Implement ${id}`, instructions: 'Implement the requirement', dependsOn, criteriaIds,
  files: [`src/${id}.ts`], state, attempts: 0,
});
const specification: Specification = {
  title: 'Requirement', summary: 'Implement a feature', constraints: [], questions: [],
  criteria: [{ id: 'AC-1', description: 'The feature is implemented', checks: [{ kind: 'script', script: 'test' }] }],
};

test('scheduler rejects missing dependencies, duplicate IDs, self cycles and multi-node cycles', () => {
  for (const graph of [
    [task('a', ['missing'])], [task('a'), task('a')], [task('a', ['a'])],
    [task('a', ['b']), task('b', ['c']), task('c', ['a'])],
  ]) assert.throws(() => validateGraph(graph));
});

test('graph validation requires every acceptance criterion to be covered and rejects invented criteria', () => {
  assert.throws(() => validateGraph([task('a')], ['AC-1', 'AC-2']), /cover/);
  assert.throws(() => validateGraph([task('a', [], 'pending', ['invented'])], ['AC-1']), /Unknown acceptance/);
  assert.doesNotThrow(() => validateGraph([task('a'), task('b', ['a'], 'pending', ['AC-2'])], ['AC-1', 'AC-2']));
});

test('ready tasks are selected deterministically and only after all dependencies completed', () => {
  const tasks = [task('z'), task('c', ['a', 'b']), task('b'), task('a')];
  assert.equal(nextReadyTask(tasks)?.id, 'a');
  assert.equal(nextReadyTask([...tasks].reverse())?.id, 'a');
  tasks.find(t => t.id === 'a')!.state = 'completed';
  assert.equal(nextReadyTask(tasks)?.id, 'b');
  tasks.find(t => t.id === 'b')!.state = 'running';
  assert.equal(nextReadyTask(tasks)?.id, 'z');
  tasks.find(t => t.id === 'b')!.state = 'completed';
  assert.equal(nextReadyTask(tasks)?.id, 'c');
});

test('failed or superseded dependencies never unblock a task', () => {
  assert.equal(nextReadyTask([task('a', [], 'failed'), task('b', ['a'])]), undefined);
  assert.equal(nextReadyTask([task('a', [], 'superseded'), task('b', ['a'])]), undefined);
});

test('change invalidates impacted tasks transitively while preserving unrelated completed work and commits', () => {
  const tasks = [task('a', [], 'completed'), task('b', ['a'], 'completed'), task('c', ['b']), task('keep', [], 'completed')];
  tasks[3]!.commit = 'existing-commit';
  tasks[3]!.attempts = 1;
  const original = structuredClone(tasks);
  const change: ChangePlan = { specification, invalidateTaskIds: ['a'], tasks: [task('replacement')] };
  const result = applyChange(tasks, change);
  assert.deepEqual(tasks, original, 'applying a change must not mutate the saved old graph');
  for (const id of ['a', 'b', 'c']) assert.equal(result.find(t => t.id === id)?.state, 'superseded');
  assert.deepEqual(result.find(t => t.id === 'keep'), original[3]);
  assert.equal(result.find(t => t.id === 'replacement')?.state, 'pending');
  assert.equal(result.find(t => t.id === 'replacement')?.attempts, 0);
});

test('change plans cannot reuse IDs, invalidate unknown tasks or retain dependencies on invalidated work', () => {
  const tasks = [task('a', [], 'completed')];
  assert.throws(() => applyChange(tasks, { specification, invalidateTaskIds: [], tasks: [task('a')] }), /new IDs/);
  assert.throws(() => applyChange(tasks, { specification, invalidateTaskIds: ['missing'], tasks: [] }), /unknown task/);
  assert.throws(() => applyChange(tasks, { specification, invalidateTaskIds: ['a'], tasks: [task('replacement', ['a'])] }), /Unknown dependency/);
});

test('change plan must invalidate tasks whose criteria were removed', () => {
  const changed: Specification = { ...specification, criteria: [{ id: 'AC-2', description: 'New goal', checks: [{ kind: 'script', script: 'test' }] }] };
  assert.throws(() => applyChange([task('old', [], 'completed')], {
    specification: changed, invalidateTaskIds: [], tasks: [task('new', [], 'pending', ['AC-2'])],
  }), /criterion was removed/);
});
