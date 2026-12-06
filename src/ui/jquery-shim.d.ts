declare module 'jquery' {
  const jQuery: ((selector?: unknown, context?: unknown) => unknown) & Record<string, unknown>;
  export default jQuery;
}
