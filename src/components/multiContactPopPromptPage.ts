import { contactValue } from '../lib/contactIdentity';
import { t } from '../i18n';

type UnknownRecord = Record<string, any>;

function getMultiContactPopPromptPageRender({ contactInfo, searchWord, platformName }: UnknownRecord): UnknownRecord {
    const filteredContactInfo = searchWord ? contactInfo.filter(c => String(c.name ?? '').toLowerCase().includes(searchWord.toLowerCase()) || String(c.id ?? '').toLowerCase().includes(searchWord.toLowerCase())) : contactInfo;
    const filteredContactList = [];
    for (const c of filteredContactInfo) {
        filteredContactList.push({
            const: contactValue(c, platformName),
            title: c.name ?? String(c.id),
            description: `${c.type} - ${c.id}`
        })
    }
    return {
        id: 'getMultiContactPopPromptPage',
        title: t('pages.multiContactPrompt.title'),
        type: 'page',
        schema: {
            type: 'object',
            properties: {
                search: {
                    type: "string",
                },
                contactList: {
                    type: 'string',
                    title: t('pages.multiContactPrompt.contacts'),
                    oneOf: filteredContactList
                }
            }
        },
        uiSchema: {
            search: {
                "ui:placeholder": t('common.labels.search'),
                "ui:label": false,
            },
            contactList: {
                "ui:field": "list",
                // "ui:showIconAsAvatar": true, // optional, default true. show icon as avatar (round) in list
            }
        },
        formData: {
            search: searchWord ?? '',
            contactInfo
        }
    }
}

export { getMultiContactPopPromptPageRender };
export default {
    getMultiContactPopPromptPageRender,
};
