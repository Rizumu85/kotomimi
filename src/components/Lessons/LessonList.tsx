/**
 * Fork: the lessons in Help, beside "Restart guide": a mark on each learned one, and any of them shown again on a
 * press, wherever the user is (`lessonStore.ask`).
 */
import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { LESSONS } from '../../lib/lessons/lessons';
import { useLessonStore } from '../../stores/lessonStore';
import { vrchatOffered } from '../../app/vrchatHandle';
import './Lessons.scss';

export function LessonList({ onPick }: { onPick(): void }) {
  const { t } = useTranslation();
  const learned = useLessonStore((s) => s.learned) ?? [];
  const ask = useLessonStore((s) => s.ask);
  const shown = LESSONS.filter((lesson) => lesson.id !== 'vrchat' || vrchatOffered());
  return (
    <div className="lesson-list">
      {shown.map((lesson) => {
        const done = learned.includes(lesson.id);
        return (
          <button key={lesson.id} type="button" className={`lesson-list__item${done ? ' is-done' : ''}`} onClick={() => { ask(lesson.id); onPick(); }}>
            {done && <Check size={12} aria-hidden="true" />}
            <span>{t(`fork.lessons.${lesson.id}.name`)}</span>
          </button>
        );
      })}
    </div>
  );
}
