import '@testing-library/jest-dom';
import { configure } from '@testing-library/react';

// screens load data first: wait up to 5 s for it (the 1 s default is too tight on a busy CI runner)
configure({ asyncUtilTimeout: 5000 });
