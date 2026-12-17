export const MEDIA_TEMPLATE_NAME_PATTERN = /_(media|video)_v(\d+)$/;

export function getBaseTemplateName(templateName: string): string {
    return templateName.replace(MEDIA_TEMPLATE_NAME_PATTERN, '');
}

// Only these definitions take a second parameter. The catalog parity test
// includes retired templates still referenced by previously queued deliveries.
export const TWO_PARAMETER_NAMES = [
    'try3_you_may_use_context_as_reference_v1',
    'try3_heres_context_for_your_next_step_v1',
    'try3_you_can_move_forward_with_context_v1',
    'acct_update_2p_v1',
    'service_notice_2p_v1',
    'order_update_2p_v1',
    'acct_greeting_2p_v1',
    'acct_greeting_2p_v2',
    'acct_detail_2p_v1',
    'acct_detail_2p_v2',
    'delivery_info_2p_v1',
    'quick_update_2p_v1',
    'quick_notice_2p_v1',
    'service_update_btn_2p_v1',
    'promo_notice_btn_2p_v1'
] as const;

const twoParameters = new Set<string>(TWO_PARAMETER_NAMES);

export function templateParameterCount(name: string): 1 | 2 {
    return twoParameters.has(getBaseTemplateName(name)) ? 2 : 1;
}
