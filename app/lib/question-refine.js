'use strict';

const MAX_CHARS = 4000;
const MAX_RESULT_CHARS = 12_000;
const FAILED = '질문을 다듬지 못했습니다. 잠시 후 다시 시도해 주세요.';

function createRefiner(run) {
  let busy = false;
  return async (draft) => {
    if (typeof draft !== 'string' || !draft.trim() || draft.length > MAX_CHARS) {
      throw new Error('4,000자 이하의 질문을 입력해 주세요.');
    }
    if (busy) throw new Error('다른 질문을 다듬고 있습니다. 잠시 후 다시 시도해 주세요.');
    busy = true;
    try {
      const response = await run(draft);
      if (typeof response !== 'string') throw new Error(FAILED);
      const text = response.replace(/^\s*<think>[\s\S]*?(?:<\/think>|$)\s*/i, '');
      if (!text.trim() || text.length > MAX_RESULT_CHARS) throw new Error(FAILED);
      return text;
    } finally {
      busy = false;
    }
  };
}

module.exports = { createRefiner, MAX_CHARS };
