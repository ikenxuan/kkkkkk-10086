/** 保留上游的编写 API，但实现上是零运行时开销的包装 */
export const defineTemplate = (definition) => definition;
/** 构建配置由本仓 Vite config 消费，这里只是对齐上游的编写辅助函数 */
export const defineConfig = (value) => value;
