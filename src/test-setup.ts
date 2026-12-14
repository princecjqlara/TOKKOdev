// React 19 checks this flag before flushing updates inside act().
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
