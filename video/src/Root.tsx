import React from 'react';
import {Composition} from 'remotion';
import './fonts';
import {Episode} from './Episode';
import {Story, storyFrames} from './Story';
import {T} from './util';

export const Root: React.FC = () => (
  <>
    <Composition id="Scout" component={Episode} durationInFrames={T.totalFrames} fps={T.fps} width={T.width} height={T.height} />
    <Composition id="StoryTwoFortySevenAM" component={Story} durationInFrames={storyFrames} fps={30} width={1080} height={1920} />
  </>
);
