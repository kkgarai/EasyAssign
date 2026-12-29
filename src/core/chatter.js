// Chatter post on the case after an Easy Assign assignment.
import { queryAll, idList, post } from './sf.js';

const fmtLeft = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000));
  return `${Math.floor(m / 60)}h ${m % 60}m`;
};

// SLA = the exact Case.SE_Initial_Response_Status__c value. Only In Progress adds a time: left to
// Case.SE_Target_Response__c, or "over" once past it. Blank shows Not Set.
export function slaText(status, target, now = Date.now()) {
  const st = String(status || '').trim();
  if (!st) return 'Not Set';
  if (st !== 'In Progress') return st;
  const left = target ? Date.parse(target) - now : NaN;
  if (!Number.isFinite(left)) return st;
  return left >= 0 ? `${st} (${fmtLeft(left)})` : `${st} (${fmtLeft(-left)} over)`;
}

const text = (t) => ({ type: 'Text', text: t });
const mention = (id) => ({ type: 'Mention', id });
const para = (segs) => [{ type: 'MarkupBegin', markupType: 'Paragraph' }, ...segs, { type: 'MarkupEnd', markupType: 'Paragraph' }];

export function chatterBody({ caseId, userId, managerId, kind, sla }) {
  const label = kind === 'returning' ? 'Returning' : 'New';
  return {
    feedElementType: 'FeedItem',
    subjectId: caseId,
    visibility: 'InternalUsers',
    body: {
      messageSegments: [
        ...para([text('Hi '), mention(userId), text(`, A ${label} Sev-1 case has been assigned to you. Please prioritise!!!`)]),
        ...para([text(`SLA : ${sla}`)]),
        ...para(managerId ? [text('FYI: '), mention(managerId)] : [text('FYI: (no manager set)')]),
        ...para([text('Thanks!!!')]),
      ],
    },
  };
}

export async function postAssignChatter({ caseId, userId, kind, now = Date.now() }) {
  const [cs, users] = await Promise.all([
    queryAll(`SELECT SE_Initial_Response_Status__c, SE_Target_Response__c FROM Case WHERE Id IN (${idList([caseId])})`),
    queryAll(`SELECT ManagerId, Manager.IsActive FROM User WHERE Id IN (${idList([userId])})`),
  ]);
  const u = users[0];
  const managerId = u?.ManagerId && u.Manager?.IsActive !== false ? u.ManagerId : null;
  const sla = slaText(cs[0]?.SE_Initial_Response_Status__c, cs[0]?.SE_Target_Response__c, now);
  await post('/chatter/feed-elements', chatterBody({ caseId, userId, managerId, kind, sla }));
  return { sla, managerId };
}
