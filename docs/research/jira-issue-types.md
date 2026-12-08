# Jira issue types and the hierarchy (research for #371)

Reference, not instructions. What is known about reading Jira's issue-type hierarchy through the REST API, and what Scope Soup does with it. Marks: **[docs]** an Atlassian page says it, **[community]** Atlassian's community or developer forum says it, **[unconfirmed]** from memory or inference, to be checked against a real site by a person before it is relied on. Examples are synthetic.

## Cloud

- Default levels are Epic 1, Story/Task/Bug 0, Sub-task -1, and the levels can be renamed. Premium and Enterprise plans can add levels **above** Epic (2, 3, ...); levels between Epic and Story, or below Sub-task, are not supported. A site-wide setting (company-managed spaces); changing it breaks existing parent links. [docs: Configure the work type hierarchy] [community]
- Each issue type carries `hierarchyLevel` (number) and `subtask` (boolean). The project's own list of types, with those fields, comes from `GET /rest/api/3/project/{key}` (`issueTypes`) or `GET /rest/api/3/issuetype/project?projectId=`. [unconfirmed: the exact field set per endpoint; the reference pages could not be fetched for this note]
- The `parent` field on create or edit links a child to its parent for every level, not only Sub-tasks. The rule people report: the parent's `hierarchyLevel` must be exactly the child's plus one; otherwise the call is refused with 400 ("Given parent issue does not belong to appropriate hierarchy"). [community]
- Atlassian's change notice says a `parent` stub's `issuetype.hierarchyLevel` is -1/0/1 and that levels above Epic are not yet reported there (an Epic's parent shows level 0); the create endpoints may refuse `parent` on an Epic. [community: Epic Link / Parent Link deprecation notice]
- Which types **at** a level may have children: the API has no flag for it. Atlassian's docs describe levels only, not per-type exceptions. A team-managed or workflow-scheme restriction (the owner's experience: a Bug takes no children) shows only as a refused create or edit. [unconfirmed]

## Data Center / Server

- Issue types have `subtask: true/false` and no level. A Sub-task's parent is the `parent` field; a Sub-task goes under any non-Sub-task issue. [unconfirmed]
- An Epic's children are set through the Epic Link custom field (`customfield_NNNNN`, per site), not `parent`. The field's id differs per site. [community]
- Nothing in the API says which types may have children.

## Synthetic example

```json
{ "key": "DEMO", "issueTypes": [
  { "name": "Epic",     "subtask": false, "hierarchyLevel": 1 },
  { "name": "Story",    "subtask": false, "hierarchyLevel": 0 },
  { "name": "Bug",      "subtask": false, "hierarchyLevel": 0 },
  { "name": "Sub-task", "subtask": true,  "hierarchyLevel": -1 } ] }
```

A site with a custom level (Story above Task) reports Epic 2, Story 1, Task and Bug 0, Sub-task -1.

## What Scope Soup does

- Keeps `issuetype.name` on the Item as read (`issueType`), refreshed with every sync; shown as a tag.
- A split's child gets a type one level below the parent's, from the project's types as read when the child is made. Cloud: the types with `hierarchyLevel` one below. Data Center: a Sub-task, unless the parent is a Sub-task or an Epic (the Epic Link field is not written). Where several types qualify: `childIssueType`, then `issueType`, then the first listed. Where none qualifies, or Jira refuses the link (a Bug that takes no children), the Item is made on its own with its parent in Scope Soup's record (decision 175); a restructuring that asks for a parent no type allows is refused (decision 179). If the project's types cannot be read, `childIssueType` is tried as before.
- The type of an existing issue is not edited: Jira usually needs its Move wizard.

## Sources

- https://support.atlassian.com/jira-cloud-administration/docs/configure-the-issue-type-hierarchy
- https://confluence.atlassian.com/jirakb/create-a-custom-work-type-hierarchy-in-jira-cloud-1387599403.html
- https://community.developer.atlassian.com/t/error-parentid-given-parent-issue-does-not-belong-to-appropriate-hierarchy/66526
- https://community.developer.atlassian.com/t/deprecation-of-the-epic-link-parent-link-and-other-related-fields-in-rest-apis-and-webhooks/54048
- https://community.developer.atlassian.com/t/how-to-detect-subtask-issue-type/50387
- https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-types/
