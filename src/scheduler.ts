import type { ChangePlan, PlannedTask, Task } from './types.js';

export function validateGraph(tasks: PlannedTask[], criteriaIds?: string[], optional: ReadonlySet<string> = new Set()): void {
  const byId=new Map(tasks.map(t=>[t.id,t]));
  if (byId.size!==tasks.length) throw new Error('Duplicate task ID');
  const visited=new Set<string>(), visiting=new Set<string>();
  const visit=(id:string):void=>{
    if(visiting.has(id)) throw new Error(`Dependency cycle at ${id}`);
    if(visited.has(id)) return;
    const task=byId.get(id); if(!task) throw new Error(`Unknown dependency: ${id}`);
    visiting.add(id); for(const dep of task.dependsOn) visit(dep);
    visiting.delete(id); visited.add(id);
    if(criteriaIds && task.criteriaIds.some(c=>!criteriaIds.includes(c))) throw new Error(`Unknown acceptance criterion in ${id}`);
  };
  for(const t of tasks) visit(t.id);
  const uncovered=criteriaIds?criteriaIds.filter(c=>!optional.has(c)&&!tasks.some(t=>t.criteriaIds.includes(c))):[];
  // Name the missing criteria so the planner can add them to a task's criteriaIds on retry.
  if(uncovered.length) throw new Error(`Plan does not cover all acceptance criteria: ${uncovered.join(', ')} are not in any task's criteriaIds. Add each to the criteriaIds of the task that implements or verifies it.`);
}
export function nextReadyTask(tasks: Task[]): Task | undefined {
  return tasks.filter(t=>t.state==='pending' && t.dependsOn.every(id=>tasks.some(d=>d.id===id&&d.state==='completed'))).sort((a,b)=>a.id.localeCompare(b.id))[0];
}
export function applyChange(tasks: Task[], change: ChangePlan): Task[] {
  const invalid=new Set(change.invalidateTaskIds);
  for(const id of invalid) if(!tasks.some(t=>t.id===id)) throw new Error(`Cannot invalidate unknown task ${id}`);
  let more=true;
  while(more){ more=false; for(const t of tasks) if(!invalid.has(t.id)&&t.dependsOn.some(d=>invalid.has(d))){ invalid.add(t.id); more=true; } }
  const newIds=new Set(change.tasks.map(t=>t.id));
  if(change.tasks.some(t=>tasks.some(old=>old.id===t.id))) throw new Error('Change tasks must use new IDs');
  const surviving=tasks.filter(t=>t.state!=='superseded'&&!invalid.has(t.id));
  for(const t of surviving) if(t.criteriaIds.some(c=>!change.specification.criteria.some(x=>x.id===c))) throw new Error(`Invalidate task ${t.id} because its criterion was removed`);
  const active:Task[]=[...surviving,...change.tasks.map(t=>({...t,state:'pending' as const,attempts:0}))];
  validateGraph(active,change.specification.criteria.map(c=>c.id));
  if(newIds.size!==change.tasks.length) throw new Error('Duplicate change task ID');
  return [...tasks.filter(t=>t.state==='superseded'||invalid.has(t.id)).map(t=>({...t,state:'superseded' as const})),...active];
}
