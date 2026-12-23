import { t } from '../../../../i18n';
import { normalizeMessageLogDateFormat } from '../../../../lib/messageLogDateFormat';

type UnknownRecord = Record<string, any>;

function getMessageLogDetailsSettingPageRender({ adminUserSettings }: UnknownRecord): UnknownRecord {
    return {
        id: 'messageLogDetailsSettingPage',
        title: t('settings.messageLogDetails.groupName'),
        type: 'page',
        schema: {
            type: 'object',
            required: [],
            properties: {
                messageLogDateFormat: {
                    type: 'object',
                    title: t('settings.messageLogDetails.dateFormat'),
                    description: t('settings.messageLogDetails.dateFormatDesc'),
                    properties: {
                        customizable: {
                            type: 'boolean',
                            title: t('common.labels.customizableByUser')
                        },
                        value: {
                            type: 'string',
                            title: t('common.labels.value'),
                            oneOf: [
                                {
                                    const: 'YYYY-MM-DD hh:mm:ss A',
                                    title: t('settings.callLogDetails.dateFormatGlobal12H')
                                },
                                {
                                    const: 'YYYY-MM-DD HH:mm:ss',
                                    title: t('settings.callLogDetails.dateFormatGlobal24H')
                                },
                                {
                                    const: 'MM/DD/YYYY hh:mm:ss A',
                                    title: t('settings.callLogDetails.dateFormatUS12H')
                                },
                                {
                                    const: 'MM/DD/YYYY HH:mm:ss',
                                    title: t('settings.callLogDetails.dateFormatUS24H')
                                },
                                {
                                    const: 'DD/MM/YYYY hh:mm:ss A',
                                    title: t('settings.callLogDetails.dateFormatEU12H')
                                },
                                {
                                    const: 'DD/MM/YYYY HH:mm:ss',
                                    title: t('settings.callLogDetails.dateFormatEU24H')
                                }
                            ]
                        }
                    }
                }
            }
        },
        uiSchema: {
            messageLogDateFormat: {
                "ui:collapsible": true,
            },
            submitButtonOptions: {
                submitText: t('common.buttons.save'),
            }
        },
        formData: {
            messageLogDateFormat: {
                customizable: adminUserSettings?.messageLogDateFormat?.customizable ?? true,
                value: normalizeMessageLogDateFormat(adminUserSettings?.messageLogDateFormat?.value)
            }
        }
    }
}

export { getMessageLogDetailsSettingPageRender };
export default {
    getMessageLogDetailsSettingPageRender,
};
