export const workerName = (name:string):string => {
  if(!/^ck-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(name))throw new Error('Invalid owned sandbox name');return name;
};
