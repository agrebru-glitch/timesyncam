export function startupSupportNotice(now: Date): { text: string; supportLabel: string } {
  const day = now.getDate();
  if (now.getMonth() === 11 && day >= 12 && day <= 15) {
    return {
      text: '🎂 У автора TimesynCam день рождения! Если хочется, можно поздравить его донатом.',
      supportLabel: 'Поздравить',
    };
  }
  return {
    text: '🚀 Разработка дорожает! Сделаем Timesyncam великим для всех!',
    supportLabel: 'Поддержать проект',
  };
}
