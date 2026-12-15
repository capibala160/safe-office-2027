export function review(body: string, roles: string[], references: Array<{body:string,title:string}>): Promise<Array<{
  start:number, quote:string, issue:string, role:string, risk:string
}>>;
export function parseOpinion(raw:string, text:string, role:string, offset:number, full:string): unknown[];

