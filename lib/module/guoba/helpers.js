export const option = (label, value = label) => ({ label, value });
export const group = (label) => ({ label, component: 'SOFT_GROUP_BEGIN' });
export const divider = (label) => ({
    component: 'Divider',
    label,
    componentProps: {
        orientation: 'left',
        plain: true
    }
});
export const input = (field, label, bottomHelpMessage = '', component = 'Input') => ({
    field,
    label,
    bottomHelpMessage,
    component,
    required: false
});
export const password = (field, label, bottomHelpMessage) => ({
    ...input(field, label, bottomHelpMessage, 'InputPassword'),
    componentProps: {
        placeholder: '建议配置'
    }
});
export const sw = (field, label, bottomHelpMessage = '') => ({
    field,
    label,
    bottomHelpMessage,
    component: 'Switch',
    required: false
});
export const num = (field, label, min = 0, max = 9999, addonAfter = '', bottomHelpMessage = '') => ({
    field,
    label,
    bottomHelpMessage,
    component: 'InputNumber',
    required: false,
    componentProps: {
        min,
        max,
        addonAfter
    }
});
export const radio = (field, label, options, bottomHelpMessage = '') => ({
    field,
    label,
    bottomHelpMessage,
    component: 'RadioGroup',
    required: false,
    componentProps: { options }
});
export const select = (field, label, options, bottomHelpMessage = '', multiple = false) => ({
    field,
    label,
    bottomHelpMessage,
    component: 'Select',
    required: false,
    componentProps: {
        options,
        ...(multiple ? { mode: 'multiple', allowCreate: false } : {})
    }
});
export const tags = (field, label, bottomHelpMessage = '') => ({
    field,
    label,
    bottomHelpMessage,
    component: 'GTags',
    required: false,
    componentProps: {
        allowCreate: true,
        allowAdd: true,
        allowDel: true
    }
});
export const slider = (field, label, min = 0, max = 1, step = 0.01, bottomHelpMessage = '') => ({
    field,
    label,
    bottomHelpMessage,
    component: 'Slider',
    required: false,
    componentProps: {
        min,
        max,
        step
    }
});
/**
 * 给表单项挂校验规则。全仓唯一写 `rules` 的地方。
 *
 * 不让调用点自己拼这个键：宿主声明里单数的 `rule` 是死键（前端 `handleRules`
 * 只解构复数 `rules`），而声明末尾的 `[k: string]: any` 让单数写法照样编译通过。
 *
 * @param schema 已经构造好的表单项
 * @param rules 校验规则，按 async-validator 的语义逐条求值
 */
export const withRules = (schema, ...rules) => ({
    ...schema,
    rules
});
