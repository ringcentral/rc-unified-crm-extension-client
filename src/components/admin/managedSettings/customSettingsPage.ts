type UnknownRecord = Record<string, any>;

function customizable(entry: UnknownRecord | undefined, uif: boolean) {
    return uif && entry ? entry.customizable === true : entry?.customizable ?? true;
}

function getCustomSettingsPageRender({ crmManifest, adminUserSettings, userSettings, uif = false }: UnknownRecord): UnknownRecord | null {
    if (!crmManifest?.settings) {
        return null;
    }
    let page: UnknownRecord =
    {
        id: 'customSettingsPage',
        title: 'CRM settings',
        type: 'page',
        schema: {
            type: 'object',
            required: [],
            properties: {
            }
        },
        uiSchema: {
            submitButtonOptions: {
                submitText: 'Save',
            },
        },
        formData: {
        }
    }
    for (const section of crmManifest.settings) {
        page.schema.properties[section.id] = {
            type: 'string',
            description: section.name
        }
        page.uiSchema[section.id] = {
            "ui:field": "typography",
            "ui:variant": "title2"
        }
        for (const setting of section.items) {
            if (uif && adminUserSettings?.[setting.id]?.isRemoved) continue;
            switch (setting.type) {
                case 'warning':
                    page.schema.properties[setting.id] = {
                        type: 'string',
                        description: setting.value
                    };
                    page.uiSchema[setting.id] = {
                        "ui:field": "admonition",
                        "ui:severity": "warning"
                    }
                    break;
                case 'inputField':
                case 'boolean':
                    page.schema.properties[setting.id] = {
                        type: 'object',
                        title: setting.name,
                        properties: {
                            customizable: {
                                type: 'boolean',
                                title: 'Customizable by user'
                            },
                            value: {
                                type: setting.type === 'inputField' ? 'string' : 'boolean',
                                title: setting.name
                            }
                        }
                    };
                    page.formData[setting.id] = {
                        customizable: customizable(adminUserSettings?.[setting.id], uif),
                        value: adminUserSettings?.[setting.id]?.value ?? setting.defaultValue
                    };
                    page.uiSchema[setting.id] = {
                        "ui:collapsible": true,
                    }
                    break;
                case 'option':
                    page.formData[setting.id] = {
                        customizable: customizable(adminUserSettings?.[setting.id], uif),
                        value: adminUserSettings?.[setting.id]?.value ?? setting?.defaultValue
                    };
                    if (setting.dynamicOptions) {
                        page.formData[setting.id].options = userSettings?.[setting.id]?.options ?? [];
                    }
                    page.uiSchema[setting.id] = {
                        "ui:collapsible": true,
                    }
                    if (setting.checkbox) {
                        page.schema.properties[setting.id] = {
                            type: 'object',
                            title: setting.name,
                            properties: {
                                customizable: {
                                    type: 'boolean',
                                    title: 'Customizable by user'
                                },
                                value: {
                                    type: 'array',
                                    title: setting.name,
                                    items: {
                                        type: 'string',
                                        enum: setting.dynamicOptions ? userSettings?.[setting.id]?.options?.map((option: UnknownRecord) => option.id) : setting.options.map((option: UnknownRecord) => option.id),
                                        enumNames: setting.dynamicOptions ? userSettings?.[setting.id]?.options?.map((option: UnknownRecord) => option.name) : setting.options.map((option: UnknownRecord) => option.name)
                                    },
                                    uniqueItems: true
                                }
                            }
                        }
                        page.uiSchema[setting.id].value = {
                            'ui:widget': 'checkboxes',
                            'ui:options': {
                                inline: true,
                            },
                        };
                    }
                    else {
                        page.schema.properties[setting.id] = {
                            type: 'object',
                            title: setting.name,
                            properties: {
                                customizable: {
                                    type: 'boolean',
                                    title: 'Customizable by user'
                                },
                                value: {
                                    type: 'string',
                                    title: setting.name,
                                    oneOf: setting.dynamicOptions ? userSettings?.[setting.id]?.options?.map((option: UnknownRecord) => ({
                                        const: option.id,
                                        title: option.name
                                    })) : setting.options.map((option: UnknownRecord) => ({
                                        const: option.id,
                                        title: option.name
                                    }))
                                }
                            }
                        };
                    }
                    break;
            }
        }
    }

    // Also surface overriding number format here (moved from Managed settings -> Call-pop)
    if (adminUserSettings?.overridingNumberFormat && !(uif && adminUserSettings.overridingNumberFormat.isRemoved)) {
        page.schema.properties.overridingNumberFormatTitle = {
            type: 'string',
            description: 'Overriding number format'
        }
        page.uiSchema.overridingNumberFormatTitle = {
            "ui:field": "typography",
            "ui:variant": "title2"
        }
        page.schema.properties.overridingNumberFormatWarning = {
            type: 'string',
            description: "Please input your overriding phone number format: (please use # to represent a number digit, eg. (###) ###-###)",
        };
        page.uiSchema.overridingNumberFormatWarning = {
            "ui:field": "admonition",
            "ui:severity": "warning"
        }
        page.schema.properties.overridingNumberFormatCustomizable = {
            type: 'boolean',
            title: 'Customizable by user'
        }
        page.formData.overridingNumberFormatCustomizable = customizable(adminUserSettings.overridingNumberFormat, uif);

        const buildFormatterField = (id, title, value) => {
            page.schema.properties[id] = {
                type: 'string',
                title,
            };
            page.formData[id] = value ?? '';
        }

        buildFormatterField('overridingNumberFormat1', 'Format 1', adminUserSettings?.overridingNumberFormat?.numberFormatter1);
        buildFormatterField('overridingNumberFormat2', 'Format 2', adminUserSettings?.overridingNumberFormat?.numberFormatter2);
        buildFormatterField('overridingNumberFormat3', 'Format 3', adminUserSettings?.overridingNumberFormat?.numberFormatter3);
    }
    return page;
}
export { getCustomSettingsPageRender };
export default {
    getCustomSettingsPageRender,
};
