export { Compare } from "./compare";

export default {
  fetch: (request: Request, env: any) => env.COMPARE.getByName("compare").fetch(request),
};
