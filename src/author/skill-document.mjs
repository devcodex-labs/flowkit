const reservedName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const maxDescriptionCodePoints = 1024;
const invalidDescriptionCodePoint = /[\uD800-\uDFFF]/u;

/** Workflow-specific supporting material is data, never another nested Skill. */
export function workflowReference(file) {
  const [root,...segments]=file.split('/');
  return root==='references' && segments.length>0 && segments.every(segment=>
    /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(segment) && !['skills','skill.md'].includes(segment.toLowerCase()) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment));
}

export function validateSkillName(name) {
  if (typeof name !== 'string' || name.length > 64 || name !== name.trim() ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || reservedName.test(name)) {
    throw new TypeError('Use a portable Skill name with 1–64 lowercase letters, digits and single hyphens');
  }
}

export function validateSkillDescription(description) {
  if (typeof description !== 'string' || !description.trim() || [...description].length > maxDescriptionCodePoints ||
    invalidDescriptionCodePoint.test(description)) {
    throw new TypeError('Skill description must contain 1–1024 Unicode characters');
  }
}

export function defaultSkillDescription(goal) {
  const heading = goal.split(/\r\n?|\n/).find(line => line.trim()) ?? '';
  const description = [...heading].slice(0, maxDescriptionCodePoints).join('');
  return description.trim() && !invalidDescriptionCodePoint.test(description) ? description : 'FlowKit workflow';
}

/** Read the quoted description from an already verified FlowKit Workflow Skill entry. */
export function readSkillDescription(entry) {
  const match = /^---\nname: [^\n]+\ndescription: ("[^\r\n]*")\n---\n/.exec(entry);
  if (!match) throw new TypeError('Workflow Skill entry is missing its generated description');
  const description = JSON.parse(match[1]);
  validateSkillDescription(description);
  return description;
}

export function skillDocument(name, description, body) {
  validateSkillName(name);
  validateSkillDescription(description);
  const quoted = JSON.stringify(description).replace(/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `---\nname: ${name}\ndescription: ${quoted}\n---\n\n${body}\n`;
}
